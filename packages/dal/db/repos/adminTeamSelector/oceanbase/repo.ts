import { sql, type SelectQueryBuilder, type SqlBool } from 'kysely';
import { EntityIdStringSchema, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { effectiveTeamMemberStatuses } from '@fastgpt/global/support/user/team/constant';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions } from '../../../types';
import { escapeSqlLikePattern } from '../../_shared/sqlLike';
import {
  AdminTeamSelectorSwitchedTeamReadSchema,
  type AdminTeamSelectorRepository,
  type AdminTeamSelectorSwitchedTeamDTO
} from '../repo.type';

const TEAM_MEMBERS_TABLE = 'team_members' as const;
const TEAMS_TABLE = 'teams' as const;

type AdminTeamSelectorTeamRow = {
  _id: string;
  name: string | null;
  owner_id: string | null;
  avatar: string | null;
  create_time: Date | null;
  delete_time: Date | null;
};

type AdminTeamSelectorMemberRow = {
  _id: string;
  team_id: string;
  user_id: string;
  status: string | null;
  last_switch_time: Date | null;
};

type AdminTeamSelectorDatabase = {
  team_members: AdminTeamSelectorMemberRow;
  teams: AdminTeamSelectorTeamRow;
};

/** 管理员团队选择器跨表只读 OceanBase（Kysely + mysql2）仓储实现（关联 `teams` 与 `team_members`）。 */
export class OceanBaseAdminTeamSelectorRepository
  extends OceanBaseRepositoryBase<
    AdminTeamSelectorDatabase,
    typeof TEAM_MEMBERS_TABLE,
    typeof AdminTeamSelectorSwitchedTeamReadSchema
  >
  implements AdminTeamSelectorRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: TEAM_MEMBERS_TABLE,
      readSchema: AdminTeamSelectorSwitchedTeamReadSchema,
      runtime
    });
  }

  private applyActiveTeamSearch<DB, TB extends keyof DB, O>(
    query: SelectQueryBuilder<DB, TB, O>,
    {
      teamAlias,
      searchLikePattern,
      excludeColumn,
      excludeTeamId
    }: {
      teamAlias?: string;
      searchLikePattern?: string;
      excludeColumn?: string;
      excludeTeamId?: string | null;
    }
  ): SelectQueryBuilder<DB, TB, O> {
    const deleteCol = teamAlias !== undefined ? `${teamAlias}.delete_time` : 'delete_time';
    const nameCol = teamAlias !== undefined ? `${teamAlias}.name` : 'name';
    let next = query.where(sql.ref(deleteCol), 'is', null);
    if (excludeTeamId !== undefined && excludeTeamId !== null) {
      const targetExcludeCol =
        excludeColumn ?? (teamAlias !== undefined ? `${teamAlias}._id` : '_id');
      next = next.where(sql.ref(targetExcludeCol), '!=', excludeTeamId);
    }
    if (searchLikePattern !== undefined) {
      next = next.where(
        () => sql<SqlBool>`LOWER(${sql.ref(nameCol)}) LIKE ${searchLikePattern} ESCAPE '!'`
      );
    }
    return next;
  }

  private mapTeamRows(
    rows: Array<{ _id: string; name: string | null; avatar: string | null }>
  ): AdminTeamSelectorSwitchedTeamDTO[] {
    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        name: row.name ?? undefined,
        avatar: row.avatar ?? undefined
      })),
      AdminTeamSelectorSwitchedTeamReadSchema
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = normalizeEntityId(EntityIdStringSchema.parse(userId));
    const normalizedCurrentTeamId =
      currentTeamId !== undefined ? this.tryNormalizeId(currentTeamId) : null;
    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 20,
      maxLimit: PaginationPageSizeLimit
    });
    const searchLikePattern =
      searchKey !== undefined && searchKey.length > 0
        ? `%${escapeSqlLikePattern(searchKey.toLowerCase())}%`
        : undefined;
    const activeMemberStatuses = [...effectiveTeamMemberStatuses];

    let pinnedRowId: string | undefined;
    let pinnedTeam: AdminTeamSelectorSwitchedTeamDTO | null = null;
    if (normalizedCurrentTeamId !== null) {
      const pinnedRow = await this.applyActiveTeamSearch(
        executor
          .selectFrom(TEAMS_TABLE)
          .select(['_id', 'name', 'avatar'])
          .where('_id', '=', normalizedCurrentTeamId)
          .where('owner_id', '=', normalizedUserId),
        { searchLikePattern }
      ).executeTakeFirst();

      if (pinnedRow !== undefined) {
        pinnedRowId = pinnedRow._id;
        // 与 Mongo 聚合结果统一走 parseList（Warn & Skip），避免单条脏 name 团队阻断整个选择器分页。
        pinnedTeam = this.mapTeamRows([pinnedRow])[0] ?? null;
      }
    }

    const pinnedId = pinnedRowId;
    const buildSwitchedOwnedBase = () =>
      this.applyActiveTeamSearch(
        executor
          .selectFrom(`${TEAMS_TABLE} as t`)
          .innerJoin(`${TEAM_MEMBERS_TABLE} as m`, (join) =>
            join
              .onRef('m.team_id', '=', 't._id')
              .on('m.user_id', '=', normalizedUserId)
              .on('m.status', 'in', activeMemberStatuses)
              .on('m.last_switch_time', 'is not', null)
          )
          .where('t.owner_id', '=', normalizedUserId),
        { teamAlias: 't', searchLikePattern, excludeTeamId: pinnedId }
      );

    const buildUnswitchedOwnedBase = () =>
      this.applyActiveTeamSearch(
        executor
          .selectFrom(`${TEAMS_TABLE} as t`)
          .where('t.owner_id', '=', normalizedUserId)
          .where(({ not, exists, selectFrom }) =>
            not(
              exists(
                selectFrom(`${TEAM_MEMBERS_TABLE} as m`)
                  .select(['m._id'])
                  .whereRef('m.team_id', '=', 't._id')
                  .where('m.user_id', '=', normalizedUserId)
                  .where('m.status', 'in', activeMemberStatuses)
                  .where('m.last_switch_time', 'is not', null)
              )
            )
          ),
        { teamAlias: 't', searchLikePattern, excludeTeamId: pinnedId }
      );

    const [switchedCountRow, unswitchedCountRow] = await this.runReadPair({
      tx,
      runFirst: () =>
        buildSwitchedOwnedBase()
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow(),
      runSecond: () =>
        buildUnswitchedOwnedBase()
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow()
    });

    const switchedCount = Number(switchedCountRow.count);
    const unswitchedCount = Number(unswitchedCountRow.count);
    const total = (pinnedRowId !== undefined ? 1 : 0) + switchedCount + unswitchedCount;

    const list: AdminTeamSelectorSwitchedTeamDTO[] = [];
    let needed = safeLimit;
    let remainingOffset = safeOffset;

    if (pinnedRowId !== undefined) {
      if (remainingOffset === 0 && needed > 0) {
        if (pinnedTeam !== null) {
          list.push(pinnedTeam);
        }
        needed -= 1;
      } else if (remainingOffset > 0) {
        remainingOffset -= 1;
      }
    }

    const needSwitched = needed > 0 && switchedCount > 0 && remainingOffset < switchedCount;
    const switchedSkip = Math.max(0, remainingOffset);
    const switchedTake = needSwitched ? Math.min(needed, switchedCount - switchedSkip) : 0;

    const offsetAfterSwitched = Math.max(0, remainingOffset - switchedCount);
    const neededAfterSwitched = needed - switchedTake;
    const needUnswitched =
      neededAfterSwitched > 0 && unswitchedCount > 0 && offsetAfterSwitched < unswitchedCount;
    const unswitchedSkip = Math.max(0, offsetAfterSwitched);
    const unswitchedTake = needUnswitched
      ? Math.min(neededAfterSwitched, unswitchedCount - unswitchedSkip)
      : 0;

    const [switchedRows, unswitchedRows] = await this.runReadPair({
      tx,
      runFirst: () =>
        switchedTake > 0
          ? buildSwitchedOwnedBase()
              .select(['t._id as _id', 't.name as name', 't.avatar as avatar'])
              .orderBy('m.last_switch_time', 'desc')
              .orderBy('t.create_time', 'desc')
              .orderBy('t._id', 'desc')
              .limit(switchedTake)
              .offset(switchedSkip)
              .execute()
          : Promise.resolve([]),
      runSecond: () =>
        unswitchedTake > 0
          ? buildUnswitchedOwnedBase()
              .select(['t._id as _id', 't.name as name', 't.avatar as avatar'])
              .orderBy('t.create_time', 'desc')
              .orderBy('t._id', 'desc')
              .limit(unswitchedTake)
              .offset(unswitchedSkip)
              .execute()
          : Promise.resolve([])
    });

    list.push(...this.mapTeamRows(switchedRows), ...this.mapTeamRows(unswitchedRows));
    return { list, total };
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = normalizeEntityId(EntityIdStringSchema.parse(userId));
    const normalizedExcludeTeamId =
      excludeTeamId !== undefined ? this.tryNormalizeId(excludeTeamId) : null;
    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 20,
      maxLimit: PaginationPageSizeLimit
    });
    const searchLikePattern =
      searchKey !== undefined && searchKey.length > 0
        ? `%${escapeSqlLikePattern(searchKey.toLowerCase())}%`
        : undefined;
    const activeMemberStatuses = [...effectiveTeamMemberStatuses];

    const buildBaseQuery = () =>
      this.applyActiveTeamSearch(
        executor
          .selectFrom(`${TEAM_MEMBERS_TABLE} as m`)
          .innerJoin(`${TEAMS_TABLE} as t`, 't._id', 'm.team_id')
          .where('m.user_id', '=', normalizedUserId)
          .where('m.status', 'in', activeMemberStatuses)
          .where('m.last_switch_time', 'is not', null)
          .where((eb) =>
            eb.or([eb('t.owner_id', 'is', null), eb('t.owner_id', '!=', normalizedUserId)])
          ),
        {
          teamAlias: 't',
          searchLikePattern,
          excludeColumn: 'm.team_id',
          excludeTeamId: normalizedExcludeTeamId
        }
      );

    const [countRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        buildBaseQuery()
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow(),
      runSecond: () =>
        buildBaseQuery()
          .select(['t._id as _id', 't.name as name', 't.avatar as avatar'])
          .orderBy('m.last_switch_time', 'desc')
          .orderBy('t.create_time', 'desc')
          .orderBy('t._id', 'desc')
          .limit(safeLimit)
          .offset(safeOffset)
          .execute()
    });

    return {
      total: Number(countRow.count),
      list: this.mapTeamRows(rows)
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUserId = normalizeEntityId(EntityIdStringSchema.parse(userId));
    const normalizedExcludeTeamId =
      excludeTeamId !== undefined ? this.tryNormalizeId(excludeTeamId) : null;
    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 20,
      maxLimit: PaginationPageSizeLimit
    });
    const searchLikePattern =
      searchKey !== undefined && searchKey.length > 0
        ? `%${escapeSqlLikePattern(searchKey.toLowerCase())}%`
        : undefined;
    const activeMemberStatuses = [...effectiveTeamMemberStatuses];

    const rows = await this.applyActiveTeamSearch(
      executor
        .selectFrom(`${TEAMS_TABLE} as t`)
        .select(['t._id as _id', 't.name as name', 't.avatar as avatar'])
        .where((eb) =>
          eb.or([eb('t.owner_id', 'is', null), eb('t.owner_id', '!=', normalizedUserId)])
        )
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom(`${TEAM_MEMBERS_TABLE} as m`)
                .select(['m._id'])
                .whereRef('m.team_id', '=', 't._id')
                .where('m.user_id', '=', normalizedUserId)
                .where('m.status', 'in', activeMemberStatuses)
                .where('m.last_switch_time', 'is not', null)
            )
          )
        ),
      { teamAlias: 't', searchLikePattern, excludeTeamId: normalizedExcludeTeamId }
    )
      .orderBy('t.create_time', 'desc')
      .orderBy('t._id', 'desc')
      .limit(safeLimit)
      .offset(safeOffset)
      .execute();

    return this.mapTeamRows(rows);
  }
}
