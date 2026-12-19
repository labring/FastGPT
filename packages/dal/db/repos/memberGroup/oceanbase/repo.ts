import { sql, type ExpressionBuilder, type Kysely, type SqlBool } from 'kysely';
import {
  createEntityId,
  EntityIdStringSchema,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { DbTransactionConflictError } from '../../../errors';
import {
  escapeSqlLike,
  OceanBaseRepositoryBase,
  sqlOceanBaseBinary,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset, dedupeNonEmptyStrings } from '../../../parse';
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
  type MemberGroupDisplayDTO,
  type MemberGroupDTO,
  type MemberGroupRepository,
  type MemberGroupSummaryDTO,
  type MemberGroupUpdateBeforeDTO,
  type UpdateMemberGroupWriteInput
} from '../repo.type';
import {
  MemberGroupTableName,
  type MemberGroupDatabase,
  type MemberGroupOceanBaseRow
} from './table';

const DEFAULT_GROUP_INIT_MAX_ATTEMPTS = 3;
// 预算内单条 SQL 绑定 team_id + searchKey + name_sha256 IN (<=400) + CAST(name AS BINARY) IN (<=400) [+ limit + offset] <= 804 个参数，严格低于 2,000 预算。
const EXACT_NAME_BATCH_SIZE = 400;

const MEMBER_GROUP_COLUMNS = ['_id', 'team_id', 'name', 'avatar', 'update_time'] as const;

type MemberGroupSelectedRow = Pick<MemberGroupOceanBaseRow, (typeof MEMBER_GROUP_COLUMNS)[number]>;

/** 利用 `name_sha256` 走 `fg_tmg_team_name` 索引并叠加二进制字节比较精确区分尾部空格与反斜杠（规避 `PAD SPACE` 与 `NO_BACKSLASH_ESCAPES`）。 */
const buildExactGroupNamePredicate = (
  eb: ExpressionBuilder<MemberGroupDatabase, typeof MemberGroupTableName>,
  name: string
) =>
  eb.and([
    eb('name_sha256', '=', hashStr(name)),
    sql<SqlBool>`CAST(\`name\` AS BINARY) = ${sqlOceanBaseBinary(name)}`
  ]);

/** 批量精确匹配组名集合（`name_sha256` 走索引 + 二进制字节级复核），调用方须确保 `names.length <= EXACT_NAME_BATCH_SIZE`。 */
const buildExactGroupNameInPredicate = (
  eb: ExpressionBuilder<MemberGroupDatabase, typeof MemberGroupTableName>,
  names: readonly string[]
) =>
  eb.and([
    eb('name_sha256', 'in', names.map(hashStr)),
    sql<SqlBool>`CAST(\`name\` AS BINARY) IN (${sql.join(names.map(sqlOceanBaseBinary))})`
  ]);

/**
 * 超预算精确名称集合匹配（`names.length > EXACT_NAME_BATCH_SIZE`）：
 * 以单条 `JSON_TABLE` 载荷 `EXISTS` 谓词参与 `COUNT(*)` / `SELECT`，无论集合规模多大仅绑定 1 个 JSON 字节参数
 * （叠加 `team_id`、`searchKey`、`limit`/`offset` 最多 5 个参数），并通过 `Buffer` 传输与 `CAST(... AS BINARY)`
 * 免疫 `NO_BACKSLASH_ESCAPES` 且严格区分尾部空格、大小写与非 BMP 字符；
 * 显式声明 `CHARACTER SET utf8mb4 COLLATE utf8mb4_bin` 以免默认 `utf8mb4_general_ci` 会话/库触发 `ERROR 1267`。
 */
const buildExactGroupNameJsonTablePredicate = (names: readonly string[]) => {
  const payloadBytes = Buffer.from(
    JSON.stringify(names.map((name) => ({ h: hashStr(name), n: name }))),
    'utf8'
  );
  return sql<SqlBool>`EXISTS (
    SELECT 1 FROM JSON_TABLE(
      CAST(CONVERT(${payloadBytes} USING utf8mb4) AS JSON),
      '$[*]' COLUMNS (
        h CHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PATH '$.h',
        n LONGTEXT PATH '$.n'
      )
    ) AS jt
    WHERE ${sql.ref(`${MemberGroupTableName}.name_sha256`)} = jt.h
      AND CAST(${sql.ref(`${MemberGroupTableName}.name`)} AS BINARY) = CAST(jt.n AS BINARY)
  )`;
};

const buildNameContainsSearchPredicate = (escapedSearch: string) =>
  sql<SqlBool>`LOWER(\`name\`) LIKE CONCAT('%', LOWER(${sqlOceanBaseUtf8Bin(escapedSearch)}), '%') ESCAPE '!'`;

const notDefaultGroupPredicate = sql<SqlBool>`CAST(\`name\` AS BINARY) != ${sqlOceanBaseBinary(DefaultGroupName)}`;

/** `team_member_groups` 的 OceanBase（Kysely + mysql2）领域仓储实现。 */
export class OceanBaseMemberGroupRepository
  extends OceanBaseRepositoryBase<
    MemberGroupDatabase,
    typeof MemberGroupTableName,
    typeof MemberGroupReadSchema
  >
  implements MemberGroupRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: MemberGroupTableName,
      readSchema: MemberGroupReadSchema,
      runtime
    });
  }

  private mapRow(row: MemberGroupSelectedRow) {
    return {
      _id: row._id,
      teamId: row.team_id,
      name: row.name,
      avatar: row.avatar,
      updateTime: row.update_time
    };
  }

  private mapSummaryRow(row: Pick<MemberGroupOceanBaseRow, '_id' | 'team_id' | 'name'>) {
    return {
      _id: row._id,
      teamId: row.team_id,
      name: row.name
    };
  }

  private mapDisplayRow(row: Pick<MemberGroupOceanBaseRow, '_id' | 'name' | 'avatar'>) {
    return {
      _id: row._id,
      name: row.name,
      avatar: row.avatar
    };
  }

  async findDisplayById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<MemberGroupDisplayDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(MemberGroupTableName)
      .select(['_id', 'name', 'avatar'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? this.mapDisplayRow(row) : undefined,
      MemberGroupDisplayReadSchema
    );
  }

  async findSummaryById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<MemberGroupSummaryDTO | null> {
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
      .selectFrom(MemberGroupTableName)
      .select(['_id', 'team_id', 'name'])
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }

    const row = await query.executeTakeFirst();
    return this.parseNullable(
      row !== undefined ? this.mapSummaryRow(row) : undefined,
      MemberGroupSummaryReadSchema
    );
  }

  async findIdByTeamAndName({
    teamId,
    name,
    tx,
    useReadReplica
  }: { teamId: string; name: string } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(MemberGroupTableName)
      .select(['_id'])
      .where('team_id', '=', normalizedTeamId)
      .where((eb) => buildExactGroupNamePredicate(eb, name))
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row, MemberGroupIdReadSchema)?._id ?? null;
  }

  async ensureDefaultGroup({
    teamId,
    tx
  }: { teamId: string } & DbWriteOptions): Promise<MemberGroupSummaryDTO> {
    const executor = this.db(tx);
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);

    // 1. 快路径纯读：绝大多数请求命中既有默认组，避免每次鉴权/列表热路径触发写入或刷新 update_time。
    const existing = await executor
      .selectFrom(MemberGroupTableName)
      .select(['_id', 'team_id', 'name'])
      .where('team_id', '=', normalizedTeamId)
      .where((eb) => buildExactGroupNamePredicate(eb, DefaultGroupName))
      .limit(1)
      .executeTakeFirst();
    if (existing !== undefined) {
      return this.parseRow(this.mapSummaryRow(existing), MemberGroupSummaryReadSchema);
    }

    // 2. 活跃事务内：先以 FOR UPDATE 当前读兜底快照滞后，仍不存在时插入；
    //    若遇并发唯一冲突（1062）绝不回查已受损事务，直接转抛 DbTransactionConflictError 交由外层重跑。
    if (tx !== undefined) {
      const lockedExisting = await executor
        .selectFrom(MemberGroupTableName)
        .select(['_id', 'team_id', 'name'])
        .where('team_id', '=', normalizedTeamId)
        .where((eb) => buildExactGroupNamePredicate(eb, DefaultGroupName))
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (lockedExisting !== undefined) {
        return this.parseRow(this.mapSummaryRow(lockedExisting), MemberGroupSummaryReadSchema);
      }

      const id = createEntityId();
      try {
        await this.withUniqueConflict(
          () =>
            executor
              .insertInto(MemberGroupTableName)
              .values({
                _id: id,
                team_id: normalizedTeamId,
                name: DefaultGroupName,
                update_time: new Date()
              })
              .execute(),
          { table: MemberGroupTableName }
        );
      } catch (error) {
        if (
          this.isUniqueConflictOnKey({
            error,
            table: MemberGroupTableName,
            keyNames: ['fg_tmg_team_name']
          })
        ) {
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent default group initialization conflict inside transaction`
          );
        }
        throw error;
      }

      return this.parseRow(
        {
          _id: id,
          teamId: normalizedTeamId,
          name: DefaultGroupName
        },
        MemberGroupSummaryReadSchema
      );
    }

    // 3. 无外部事务：单条 autocommit INSERT，仅在精准命中 (team_id, name) 唯一约束时回查权威记录；
    //    其他唯一键冲突（如 PRIMARY）或普通数据库异常直接fail-fast 抛出，绝不吞错。
    for (let attempt = 0; attempt < DEFAULT_GROUP_INIT_MAX_ATTEMPTS; attempt += 1) {
      const id = createEntityId();
      try {
        await this.withUniqueConflict(
          () =>
            executor
              .insertInto(MemberGroupTableName)
              .values({
                _id: id,
                team_id: normalizedTeamId,
                name: DefaultGroupName,
                update_time: new Date()
              })
              .execute(),
          { table: MemberGroupTableName }
        );
        return this.parseRow(
          {
            _id: id,
            teamId: normalizedTeamId,
            name: DefaultGroupName
          },
          MemberGroupSummaryReadSchema
        );
      } catch (error) {
        if (
          this.isUniqueConflictOnKey({
            error,
            table: MemberGroupTableName,
            keyNames: ['fg_tmg_team_name']
          })
        ) {
          const authoritative = await executor
            .selectFrom(MemberGroupTableName)
            .select(['_id', 'team_id', 'name'])
            .where('team_id', '=', normalizedTeamId)
            .where((eb) => buildExactGroupNamePredicate(eb, DefaultGroupName))
            .limit(1)
            .executeTakeFirst();
          if (authoritative !== undefined) {
            return this.parseRow(this.mapSummaryRow(authoritative), MemberGroupSummaryReadSchema);
          }
          continue;
        }
        throw error;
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validGroupIds = toUniqueEntityIds(groupIds);
    if (normalizedTeamId === null || validGroupIds.length === 0) {
      return new Set();
    }

    const foundIds = new Set<string>();
    for (const batch of this.chunkBatch(validGroupIds)) {
      const rows = await executor
        .selectFrom(MemberGroupTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', [...batch])
        .orderBy('_id', 'asc')
        .execute();
      for (const parsed of this.parseList(rows, MemberGroupIdReadSchema)) {
        foundIds.add(parsed._id);
      }
    }
    return foundIds;
  }

  async listIdsByTeam({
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
      .selectFrom(MemberGroupTableName)
      .select(['_id'])
      .where('team_id', '=', normalizedTeamId)
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(rows, MemberGroupIdReadSchema).map((item) => item._id);
  }

  async listSummariesByIds({
    teamId,
    groupIds,
    tx,
    useReadReplica
  }: { teamId: string; groupIds: readonly string[] } & DbReadOptions): Promise<
    MemberGroupSummaryDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validGroupIds = toUniqueEntityIds(groupIds);
    if (normalizedTeamId === null || validGroupIds.length === 0) {
      return [];
    }

    const results: MemberGroupSummaryDTO[] = [];
    for (const batch of this.chunkBatch(validGroupIds)) {
      const rows = await executor
        .selectFrom(MemberGroupTableName)
        .select(['_id', 'team_id', 'name'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', [...batch])
        .orderBy('_id', 'asc')
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => this.mapSummaryRow(row)),
          MemberGroupSummaryReadSchema
        )
      );
    }
    return results;
  }

  async listDisplaysByIds({
    teamId,
    groupIds,
    tx,
    useReadReplica
  }: { teamId: string; groupIds: readonly string[] } & DbReadOptions): Promise<
    MemberGroupDisplayDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validGroupIds = toUniqueEntityIds(groupIds);
    if (normalizedTeamId === null || validGroupIds.length === 0) {
      return [];
    }

    const results: MemberGroupDisplayDTO[] = [];
    for (const batch of this.chunkBatch(validGroupIds)) {
      const rows = await executor
        .selectFrom(MemberGroupTableName)
        .select(['_id', 'name', 'avatar'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', [...batch])
        .orderBy('_id', 'asc')
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => this.mapDisplayRow(row)),
          MemberGroupDisplayReadSchema
        )
      );
    }
    return results;
  }

  async listSummariesByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<MemberGroupSummaryDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(MemberGroupTableName)
      .select(['_id', 'team_id', 'name'])
      .where('team_id', '=', normalizedTeamId)
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(
      rows.map((row) => this.mapSummaryRow(row)),
      MemberGroupSummaryReadSchema
    );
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const safeLimit =
      limit !== undefined
        ? clampQueryLimit(limit, { defaultLimit: 30, maxLimit: PaginationPageSizeLimit })
        : undefined;

    const rows = await executor
      .selectFrom(MemberGroupTableName)
      .select(MEMBER_GROUP_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .$if(searchKey !== undefined && searchKey.length > 0, (qb) => {
        const escapedSearch = escapeSqlLike(searchKey ?? '');
        return qb.where(buildNameContainsSearchPredicate(escapedSearch));
      })
      .orderBy('update_time', 'desc')
      .orderBy('_id', 'desc')
      .$if(safeLimit !== undefined, (qb) => qb.limit(safeLimit ?? 30))
      .execute();
    return this.parseList(rows.map((row) => this.mapRow(row)));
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 20,
      maxLimit: PaginationPageSizeLimit
    });

    const hasSearchKey = searchKey !== undefined && searchKey.length > 0;
    const escapedSearch = hasSearchKey ? escapeSqlLike(searchKey) : undefined;
    const exactNames = hasSearchKey ? dedupeNonEmptyStrings(includeExactNames ?? []) : [];

    // 计数与列表复用同一套单条 SQL 谓词（经 runReadPair 在活跃 tx 内串行、无 tx 时并发），
    // 确保单页 SELECT 处于单一 MVCC 快照内，避免无事务并发改名造成漏行或按旧 ID 回表返回不匹配行。
    const searchPredicate =
      escapedSearch !== undefined ? buildNameContainsSearchPredicate(escapedSearch) : undefined;
    const combinedPredicate =
      searchPredicate !== undefined && exactNames.length > 0
        ? (eb: ExpressionBuilder<MemberGroupDatabase, typeof MemberGroupTableName>) =>
            eb.or([
              searchPredicate,
              exactNames.length <= EXACT_NAME_BATCH_SIZE
                ? buildExactGroupNameInPredicate(eb, exactNames)
                : buildExactGroupNameJsonTablePredicate(exactNames)
            ])
        : undefined;

    const applyFilters = <
      TQuery extends ReturnType<typeof executor.selectFrom<typeof MemberGroupTableName>>
    >(
      baseQuery: TQuery
    ) => {
      let filtered = baseQuery.where('team_id', '=', normalizedTeamId);
      if (combinedPredicate !== undefined) {
        filtered = filtered.where(combinedPredicate);
      } else if (searchPredicate !== undefined) {
        filtered = filtered.where(searchPredicate);
      }
      return filtered;
    };

    const [countRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        applyFilters(executor.selectFrom(MemberGroupTableName))
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow(),
      runSecond: () =>
        applyFilters(executor.selectFrom(MemberGroupTableName))
          .select(['_id', 'name', 'avatar'])
          .orderBy('_id', 'asc')
          .limit(safeLimit)
          .offset(safeOffset)
          .execute()
    });

    return {
      total: Number(countRow.count),
      list: this.parseList(
        rows.map((row) => this.mapDisplayRow(row)),
        MemberGroupDisplayReadSchema
      )
    };
  }

  async create({
    data,
    tx
  }: { data: CreateMemberGroupWriteInput } & DbWriteOptions): Promise<MemberGroupDTO> {
    const executor = this.db(tx);
    const parsed = CreateMemberGroupWriteSchema.parse(data);
    const id = createEntityId();
    const updateTime = new Date();

    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(MemberGroupTableName)
          .values({
            _id: id,
            team_id: parsed.teamId,
            name: parsed.name,
            avatar: parsed.avatar ?? null,
            update_time: updateTime
          })
          .execute(),
      { table: MemberGroupTableName }
    );

    return this.parseRow({
      _id: id,
      teamId: parsed.teamId,
      name: parsed.name,
      avatar: parsed.avatar,
      updateTime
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
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const parsed = UpdateMemberGroupWriteSchema.parse(data);

    const executeUpdate = async (
      txExecutor: Kysely<MemberGroupDatabase>
    ): Promise<MemberGroupUpdateBeforeDTO | null> => {
      const previous = await txExecutor
        .selectFrom(MemberGroupTableName)
        .select(['_id', 'avatar'])
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .where(notDefaultGroupPredicate)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();

      if (previous === undefined) {
        return null;
      }

      // 即使仅替换成员列表（name/avatar 均未传入）也必须真实推进 update_time 至少 1ms，
      // 借父聚合根写锁串行化空成员组并发全量替换。
      await this.withUniqueConflict(
        () =>
          txExecutor
            .updateTable(MemberGroupTableName)
            .set({
              ...(parsed.name !== undefined ? { name: parsed.name } : {}),
              ...(parsed.avatar !== undefined ? { avatar: parsed.avatar } : {}),
              update_time: sql<Date>`CASE WHEN \`update_time\` >= UTC_TIMESTAMP(3) THEN DATE_ADD(\`update_time\`, INTERVAL 1000 MICROSECOND) ELSE UTC_TIMESTAMP(3) END`
            })
            .where('_id', '=', normalizedId)
            .where('team_id', '=', normalizedTeamId)
            .where(notDefaultGroupPredicate)
            .execute(),
        { table: MemberGroupTableName }
      );

      return this.parseRow(
        {
          _id: previous._id,
          avatar: previous.avatar
        },
        MemberGroupUpdateBeforeReadSchema
      );
    };

    return this.runWithTx({
      tx,
      executor,
      fn: executeUpdate
    });
  }

  async updateDefaultGroupAvatar({
    teamId,
    avatar,
    tx
  }: { teamId: string; avatar: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }

    const res = await executor
      .updateTable(MemberGroupTableName)
      .set({
        avatar,
        update_time: sql<Date>`UTC_TIMESTAMP(3)`
      })
      .where('team_id', '=', normalizedTeamId)
      .where((eb) => buildExactGroupNamePredicate(eb, DefaultGroupName))
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async deleteById({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return false;
    }

    const res = await executor
      .deleteFrom(MemberGroupTableName)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n) > 0;
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(MemberGroupTableName)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }
}
