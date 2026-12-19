import { sql, type ExpressionBuilder, type Kysely, type SqlBool } from 'kysely';
import {
  createEntityId,
  EntityIdStringSchema,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { getNanoid, hashStr } from '@fastgpt/global/common/string/tools';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  escapeSqlLike,
  OceanBaseRepositoryBase,
  sqlOceanBaseBinary,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { clampQueryLimit, dedupeNonEmptyStrings, resolveEntityIdScope } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateOrgWriteSchema,
  OrgAuditDisplayReadSchema,
  OrgDisplayReadSchema,
  OrgIdReadSchema,
  OrgNamePathIdReadSchema,
  OrgNameReadSchema,
  OrgPathIdReadSchema,
  OrgPathReadSchema,
  OrgReadSchema,
  OrgTreeDisplayReadSchema,
  OrgTreeNodeReadSchema,
  OrgUpdateBeforeReadSchema,
  UpdateOrgPathItemWriteSchema,
  UpdateOrgWriteSchema,
  type CreateOrgWriteInput,
  type OrgAuditDisplayDTO,
  type OrgDisplayDTO,
  type OrgDTO,
  type OrgNameDTO,
  type OrgNamePathIdDTO,
  type OrgPathDTO,
  type OrgPathIdDTO,
  type OrgRepository,
  type OrgTeamPathIdsQuery,
  type OrgTreeDisplayDTO,
  type OrgTreeNodeDTO,
  type OrgUpdateBeforeDTO,
  type UpdateOrgPathItemWriteInput,
  type UpdateOrgWriteInput
} from '../repo.type';
import { OrgTableName, type OrgDatabase, type OrgOceanBaseRow } from './table';

const MAX_OR_BRANCHES_PER_QUERY = 100;
const MAX_OR_PATH_IDS_PER_QUERY = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE;

const ORG_COLUMNS = [
  '_id',
  'team_id',
  'path_id',
  'path',
  'name',
  'avatar',
  'description',
  'update_time'
] as const;

type OrgSelectedRow = Pick<OrgOceanBaseRow, (typeof ORG_COLUMNS)[number]>;

/**
 * 构建带前缀索引 `fg_torg_team_path` 友好且字节级精确（保留尾空格与单反斜杠）的 `path` 等值条件。
 */
const buildExactPathPredicate = (
  eb: ExpressionBuilder<OrgDatabase, typeof OrgTableName>,
  targetPath: string
) =>
  eb.and([
    sql<SqlBool>`\`path\` = ${sqlOceanBaseUtf8Bin(targetPath)}`,
    sql<SqlBool>`CAST(\`path\` AS BINARY) = ${sqlOceanBaseBinary(targetPath)}`
  ]);

/**
 * 利用 `path_id_sha256` 走 `fg_torg_team_path_id` 索引并叠加二进制强转精确匹配 `path_id` 集合（支持任意长度、尾空格区分与单反斜杠无损传输）。
 */
const buildExactPathIdInPredicate = (
  eb: ExpressionBuilder<OrgDatabase, typeof OrgTableName>,
  pathIds: readonly string[]
) =>
  eb.and([
    eb('path_id_sha256', 'in', pathIds.map(hashStr)),
    sql<SqlBool>`CAST(\`path_id\` AS BINARY) IN (${sql.join(pathIds.map(sqlOceanBaseBinary))})`
  ]);

const buildPathPrefixPredicate = (pathPrefix: string) => {
  const escapedPrefix = escapeSqlLike(pathPrefix);
  if (pathPrefix.endsWith('/')) {
    const pattern = `${escapedPrefix}%`;
    return sql<SqlBool>`\`path\` LIKE ${sqlOceanBaseUtf8Bin(pattern)} ESCAPE '!'`;
  }
  const prefixPattern = `${escapedPrefix}%`;
  const childPrefixPattern = `${escapedPrefix}/%`;
  return (eb: ExpressionBuilder<OrgDatabase, typeof OrgTableName>) =>
    // 前置公共 LIKE 谓词让 SeekDB 命中 fg_torg_team_path(team_id, path(191)) 范围扫描，避免 OR 分支退化为扫描整个 team_id。
    eb.and([
      sql<SqlBool>`\`path\` LIKE ${sqlOceanBaseUtf8Bin(prefixPattern)} ESCAPE '!'`,
      eb.or([
        buildExactPathPredicate(eb, pathPrefix),
        sql<SqlBool>`\`path\` LIKE ${sqlOceanBaseUtf8Bin(childPrefixPattern)} ESCAPE '!'`
      ])
    ]);
};

/** `team_orgs` 的 OceanBase（Kysely + mysql2）领域仓储实现。 */
export class OceanBaseOrgRepository
  extends OceanBaseRepositoryBase<OrgDatabase, typeof OrgTableName, typeof OrgReadSchema>
  implements OrgRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: OrgTableName,
      readSchema: OrgReadSchema,
      runtime
    });
  }

  private mapRow(row: OrgSelectedRow) {
    return {
      _id: row._id,
      teamId: row.team_id,
      pathId: row.path_id,
      path: row.path,
      name: row.name,
      avatar: row.avatar,
      description: row.description,
      updateTime: row.update_time
    };
  }

  private mapTreeNodeRow(
    row: Pick<OrgOceanBaseRow, '_id' | 'team_id' | 'path_id' | 'path' | 'name'>
  ) {
    return {
      _id: row._id,
      teamId: row.team_id,
      pathId: row.path_id,
      path: row.path,
      name: row.name
    };
  }

  private mapTreeDisplayRow(
    row: Pick<OrgOceanBaseRow, '_id' | 'path' | 'path_id' | 'name' | 'avatar'>
  ) {
    return {
      _id: row._id,
      path: row.path,
      pathId: row.path_id,
      name: row.name,
      avatar: row.avatar
    };
  }

  async findTreeDisplayById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<OrgTreeDisplayDTO | null> {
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
      .selectFrom(OrgTableName)
      .select(['_id', 'path', 'path_id', 'name', 'avatar'])
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }

    const row = await query.executeTakeFirst();
    return this.parseNullable(
      row !== undefined ? this.mapTreeDisplayRow(row) : undefined,
      OrgTreeDisplayReadSchema
    );
  }

  async findTreeNodeById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<OrgTreeNodeDTO | null> {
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
      .selectFrom(OrgTableName)
      .select(['_id', 'team_id', 'path_id', 'path', 'name'])
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }

    const row = await query.executeTakeFirst();
    return this.parseNullable(
      row !== undefined ? this.mapTreeNodeRow(row) : undefined,
      OrgTreeNodeReadSchema
    );
  }

  async findDisplayById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<OrgDisplayDTO | null> {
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
      .selectFrom(OrgTableName)
      .select(['_id', 'name', 'avatar'])
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }

    const row = await query.executeTakeFirst();
    return this.parseNullable(row, OrgDisplayReadSchema);
  }

  async findRootByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<OrgTreeNodeDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(OrgTableName)
      .select(['_id', 'team_id', 'path_id', 'path', 'name'])
      .where('team_id', '=', normalizedTeamId)
      .where((eb) => buildExactPathPredicate(eb, ''))
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? this.mapTreeNodeRow(row) : undefined,
      OrgTreeNodeReadSchema
    );
  }

  async findTeamOrgIds({
    teamId,
    orgIds,
    tx,
    useReadReplica
  }: { teamId: string; orgIds: readonly string[] } & DbReadOptions): Promise<Set<string>> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validOrgIds = toUniqueEntityIds(orgIds);
    if (normalizedTeamId === null || validOrgIds.length === 0) {
      return new Set();
    }

    const foundIds = new Set<string>();
    for (const chunk of this.chunkBatch(validOrgIds)) {
      const rows = await executor
        .selectFrom(OrgTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', [...chunk])
        .orderBy('_id', 'asc')
        .execute();
      for (const parsed of this.parseList(rows, OrgIdReadSchema)) {
        foundIds.add(parsed._id);
      }
    }
    return foundIds;
  }

  async listIdsByTeamAndPathIds({
    teamId,
    pathIds,
    tx,
    useReadReplica
  }: { teamId: string; pathIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniquePathIds = dedupeNonEmptyStrings(pathIds);
    if (normalizedTeamId === null || uniquePathIds.length === 0) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(uniquePathIds)) {
      const rows = await executor
        .selectFrom(OrgTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where((eb) => buildExactPathIdInPredicate(eb, chunk))
        .orderBy('_id', 'asc')
        .execute();
      for (const parsed of this.parseList(rows, OrgIdReadSchema)) {
        results.push(parsed._id);
      }
    }
    return results;
  }

  async listPathsByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<OrgPathDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: OrgPathDTO[] = [];
    for (const chunk of this.chunkBatch(validIds)) {
      let query = executor
        .selectFrom(OrgTableName)
        .select(['_id', 'path'])
        .where('_id', 'in', [...chunk]);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const rows = await query.orderBy('_id', 'asc').execute();
      results.push(...this.parseList(rows, OrgPathReadSchema));
    }
    return results;
  }

  async listPathsByTeamAndPathPrefix({
    teamId,
    pathPrefix,
    tx,
    useReadReplica
  }: { teamId: string; pathPrefix: string } & DbReadOptions): Promise<OrgPathDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(OrgTableName)
      .select(['_id', 'path'])
      .where('team_id', '=', normalizedTeamId)
      .where(buildPathPrefixPredicate(pathPrefix))
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(rows, OrgPathReadSchema);
  }

  async listPathIdsByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<OrgPathIdDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(OrgTableName)
      .select(['_id', 'path_id'])
      .where('team_id', '=', normalizedTeamId)
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(
      rows.map((row) => ({ _id: row._id, pathId: row.path_id })),
      OrgPathIdReadSchema
    );
  }

  async existsByTeamAndPathPrefix({
    teamId,
    pathPrefix,
    tx,
    useReadReplica
  }: { teamId: string; pathPrefix: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(OrgTableName)
      .select(['_id'])
      .where('team_id', '=', normalizedTeamId)
      .where(buildPathPrefixPredicate(pathPrefix))
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async listNamesByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<OrgNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: OrgNameDTO[] = [];
    for (const chunk of this.chunkBatch(validIds)) {
      let query = executor
        .selectFrom(OrgTableName)
        .select(['_id', 'name'])
        .where('_id', 'in', [...chunk]);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const rows = await query.orderBy('_id', 'asc').execute();
      results.push(...this.parseList(rows, OrgNameReadSchema));
    }
    return results;
  }

  async listNamePathIdsByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<OrgNamePathIdDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const validIds = toUniqueEntityIds(ids);
    if (validIds.length === 0) {
      return [];
    }

    const results: OrgNamePathIdDTO[] = [];
    for (const chunk of this.chunkBatch(validIds)) {
      const rows = await executor
        .selectFrom(OrgTableName)
        .select(['_id', 'name', 'path_id'])
        .where('_id', 'in', [...chunk])
        .orderBy('_id', 'asc')
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({ _id: row._id, name: row.name, pathId: row.path_id })),
          OrgNamePathIdReadSchema
        )
      );
    }
    return results;
  }

  async listNamesByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<OrgNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(OrgTableName)
      .select(['_id', 'name'])
      .where('team_id', '=', normalizedTeamId)
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(rows, OrgNameReadSchema);
  }

  async listDisplaysByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<OrgDisplayDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: OrgDisplayDTO[] = [];
    for (const chunk of this.chunkBatch(validIds)) {
      let query = executor
        .selectFrom(OrgTableName)
        .select(['_id', 'name', 'avatar'])
        .where('_id', 'in', [...chunk]);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const rows = await query.orderBy('_id', 'asc').execute();
      results.push(...this.parseList(rows, OrgDisplayReadSchema));
    }
    return results;
  }

  async listAuditDisplaysByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<OrgAuditDisplayDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    // 严格校验 teamId：审计补查依赖 Promise.allSettled 拒绝分支保留原始快照，非法 teamId 绝不能静默返回 []。
    const validTeamId = EntityIdStringSchema.parse(teamId);
    const validIds = toUniqueEntityIds(ids);
    if (validIds.length === 0) {
      return [];
    }

    const results: OrgAuditDisplayDTO[] = [];
    for (const chunk of this.chunkBatch(validIds)) {
      const rows = await executor
        .selectFrom(OrgTableName)
        .select(['_id', 'name', 'avatar'])
        .where('team_id', '=', validTeamId)
        .where('_id', 'in', [...chunk])
        .orderBy('_id', 'asc')
        .execute();
      results.push(...this.parseList(rows, OrgAuditDisplayReadSchema));
    }
    return results;
  }

  async listTreeDisplaysByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<OrgTreeDisplayDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(OrgTableName)
      .select(['_id', 'path', 'path_id', 'name', 'avatar'])
      .where('team_id', '=', normalizedTeamId)
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(
      rows.map((row) => this.mapTreeDisplayRow(row)),
      OrgTreeDisplayReadSchema
    );
  }

  async listTreeNodesByIds({
    ids,
    teamId,
    teamIds,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    teamId?: string;
    teamIds?: readonly string[];
  } & DbReadOptions): Promise<OrgTreeNodeDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const teamScopeIds = resolveEntityIdScope({ singleId: teamId, multiIds: teamIds });
    const validIds = toUniqueEntityIds(ids);
    if (teamScopeIds === null || validIds.length === 0) {
      return [];
    }

    const results: OrgTreeNodeDTO[] = [];
    if (teamScopeIds === undefined) {
      for (const idChunk of this.chunkBatch(validIds)) {
        const rows = await executor
          .selectFrom(OrgTableName)
          .select(['_id', 'team_id', 'path_id', 'path', 'name'])
          .where('_id', 'in', [...idChunk])
          .orderBy('_id', 'asc')
          .execute();
        results.push(
          ...this.parseList(
            rows.map((row) => this.mapTreeNodeRow(row)),
            OrgTreeNodeReadSchema
          )
        );
      }
      return results;
    }

    for (const teamChunk of this.chunkBatch(teamScopeIds)) {
      for (const idChunk of this.chunkBatch(validIds)) {
        const rows = await executor
          .selectFrom(OrgTableName)
          .select(['_id', 'team_id', 'path_id', 'path', 'name'])
          .where('team_id', 'in', [...teamChunk])
          .where('_id', 'in', [...idChunk])
          .orderBy('_id', 'asc')
          .execute();
        results.push(
          ...this.parseList(
            rows.map((row) => this.mapTreeNodeRow(row)),
            OrgTreeNodeReadSchema
          )
        );
      }
    }
    return results;
  }

  async listTreeNodesByTeamPathIds({
    queries,
    tx,
    useReadReplica
  }: { queries: readonly OrgTeamPathIdsQuery[] } & DbReadOptions): Promise<OrgTreeNodeDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });

    // 按规范化 teamId 归并去重 pathIds，避免重复拼接 OR 分支。
    const pathIdsByTeam = new Map<string, Set<string>>();
    for (const query of queries) {
      if (this.tryNormalizeId(query.teamId) === null) {
        continue;
      }
      const uniquePaths = dedupeNonEmptyStrings(query.pathIds);
      if (uniquePaths.length === 0) {
        continue;
      }
      const normalizedTeamId = normalizeEntityId(query.teamId);
      const existing = pathIdsByTeam.get(normalizedTeamId) ?? new Set<string>();
      for (const pathId of uniquePaths) {
        existing.add(pathId);
      }
      pathIdsByTeam.set(normalizedTeamId, existing);
    }

    if (pathIdsByTeam.size === 0) {
      return [];
    }

    if (pathIdsByTeam.size === 1) {
      const [[singleTeamId, pathIdSet]] = Array.from(pathIdsByTeam.entries());
      const results: OrgTreeNodeDTO[] = [];
      for (const pathChunk of this.chunkBatch(Array.from(pathIdSet), MAX_OR_PATH_IDS_PER_QUERY)) {
        const rows = await executor
          .selectFrom(OrgTableName)
          .select(['_id', 'team_id', 'path_id', 'path', 'name'])
          .where('team_id', '=', singleTeamId)
          .where((eb) => buildExactPathIdInPredicate(eb, pathChunk))
          .orderBy('_id', 'asc')
          .execute();
        results.push(
          ...this.parseList(
            rows.map((row) => this.mapTreeNodeRow(row)),
            OrgTreeNodeReadSchema
          )
        );
      }
      return results;
    }

    const orClauses: Array<{ teamId: string; pathIds: readonly string[] }> = [];
    for (const [normalizedTeamId, pathIdSet] of pathIdsByTeam.entries()) {
      for (const pathChunk of this.chunkBatch(Array.from(pathIdSet), MAX_OR_PATH_IDS_PER_QUERY)) {
        orClauses.push({
          teamId: normalizedTeamId,
          pathIds: pathChunk
        });
      }
    }

    // 同时约束 OR 分支数与累计 pathId 数量，确保单条 SQL 绑定参数不超过 MAX_OR_PATH_IDS_PER_QUERY * 2 + MAX_OR_BRANCHES_PER_QUERY（1,100），防止 SeekDB errno 4013 租户 OOM。
    const clauseBatches: Array<Array<{ teamId: string; pathIds: readonly string[] }>> = [];
    let currentBatch: Array<{ teamId: string; pathIds: readonly string[] }> = [];
    let currentPathIdCount = 0;
    for (const clause of orClauses) {
      if (
        currentBatch.length > 0 &&
        (currentBatch.length >= MAX_OR_BRANCHES_PER_QUERY ||
          currentPathIdCount + clause.pathIds.length > MAX_OR_PATH_IDS_PER_QUERY)
      ) {
        clauseBatches.push(currentBatch);
        currentBatch = [];
        currentPathIdCount = 0;
      }
      currentBatch.push(clause);
      currentPathIdCount += clause.pathIds.length;
    }
    if (currentBatch.length > 0) {
      clauseBatches.push(currentBatch);
    }

    const results: OrgTreeNodeDTO[] = [];
    for (const clauseBatch of clauseBatches) {
      const rows = await executor
        .selectFrom(OrgTableName)
        .select(['_id', 'team_id', 'path_id', 'path', 'name'])
        .where((eb) =>
          eb.or(
            clauseBatch.map((clause) =>
              eb.and([
                eb('team_id', '=', clause.teamId),
                buildExactPathIdInPredicate(eb, clause.pathIds)
              ])
            )
          )
        )
        .orderBy('_id', 'asc')
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => this.mapTreeNodeRow(row)),
          OrgTreeNodeReadSchema
        )
      );
    }
    return results;
  }

  async listByTeam({
    teamId,
    path,
    searchKey,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    path?: string;
    searchKey?: string;
    limit?: number;
  } & DbReadOptions): Promise<OrgDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const safeLimit =
      limit !== undefined
        ? clampQueryLimit(limit, { defaultLimit: 10, maxLimit: PaginationPageSizeLimit })
        : undefined;

    const rows = await executor
      .selectFrom(OrgTableName)
      .select(ORG_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .$if(path !== undefined, (qb) => qb.where((eb) => buildExactPathPredicate(eb, path ?? '')))
      .$if(searchKey !== undefined && searchKey.length > 0, (qb) => {
        const escapedSearch = escapeSqlLike(searchKey ?? '');
        return qb.where(
          sql<SqlBool>`LOWER(\`name\`) LIKE CONCAT('%', LOWER(${sqlOceanBaseUtf8Bin(escapedSearch)}), '%') ESCAPE '!'`
        );
      })
      .orderBy('_id', 'asc')
      .$if(safeLimit !== undefined, (qb) => qb.limit(safeLimit ?? 10))
      .execute();
    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async countByTeamAndPath({
    teamId,
    path,
    tx,
    useReadReplica
  }: { teamId: string; path: string } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const row = await executor
      .selectFrom(OrgTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('team_id', '=', normalizedTeamId)
      .where((eb) => buildExactPathPredicate(eb, path))
      .executeTakeFirstOrThrow();

    return Number(row.count);
  }

  async create({ data, tx }: { data: CreateOrgWriteInput } & DbWriteOptions): Promise<OrgDTO> {
    const executor = this.db(tx);
    const parsed = CreateOrgWriteSchema.parse(data);
    const id = createEntityId();
    const pathId = parsed.pathId ?? getNanoid();
    const updateTime = new Date();

    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(OrgTableName)
          .values({
            _id: id,
            team_id: parsed.teamId,
            path_id: pathId,
            path: parsed.path,
            name: parsed.name,
            avatar: parsed.avatar ?? null,
            description: parsed.description ?? null,
            update_time: updateTime
          })
          .execute(),
      { table: OrgTableName }
    );

    return this.parseRow({
      _id: id,
      teamId: parsed.teamId,
      pathId,
      path: parsed.path,
      name: parsed.name,
      avatar: parsed.avatar,
      description: parsed.description,
      updateTime
    });
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateOrgWriteInput[] } & DbWriteOptions): Promise<OrgDTO[]> {
    const executor = this.db(tx);
    if (items.length === 0) {
      return [];
    }

    const now = new Date();
    const rows: OrgSelectedRow[] = items.map((item) => {
      const parsed = CreateOrgWriteSchema.parse(item);
      return {
        _id: createEntityId(),
        team_id: parsed.teamId,
        path_id: parsed.pathId ?? getNanoid(),
        path: parsed.path,
        name: parsed.name,
        avatar: parsed.avatar ?? null,
        description: parsed.description ?? null,
        update_time: now
      };
    });

    void executor;
    await this.insertChunked({ rows, tx });
    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async updateNonRootById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    data: UpdateOrgWriteInput;
  } & DbWriteOptions): Promise<OrgUpdateBeforeDTO | null> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const parsed = UpdateOrgWriteSchema.parse(data);

    const executeUpdate = async (
      txExecutor: Kysely<OrgDatabase>
    ): Promise<OrgUpdateBeforeDTO | null> => {
      const previous = await txExecutor
        .selectFrom(OrgTableName)
        .select(['_id', 'name', 'avatar', 'description'])
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .where(sql<SqlBool>`CHAR_LENGTH(\`path\`) > 0`)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();

      if (previous === undefined) {
        return null;
      }

      await txExecutor
        .updateTable(OrgTableName)
        .set({
          ...(parsed.name !== undefined ? { name: parsed.name } : {}),
          ...(parsed.avatar !== undefined ? { avatar: parsed.avatar } : {}),
          ...(parsed.description !== undefined ? { description: parsed.description } : {}),
          update_time: sql<Date>`UTC_TIMESTAMP(3)`
        })
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .where(sql<SqlBool>`CHAR_LENGTH(\`path\`) > 0`)
        .execute();

      return this.parseRow(
        {
          _id: previous._id,
          name: previous.name,
          avatar: previous.avatar,
          description: previous.description
        },
        OrgUpdateBeforeReadSchema
      );
    };

    return this.runWithTx({
      tx,
      executor,
      fn: executeUpdate
    });
  }

  async updatePaths({
    teamId,
    updates,
    tx
  }: {
    teamId: string;
    updates: readonly UpdateOrgPathItemWriteInput[];
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || updates.length === 0) {
      return 0;
    }

    const parsedUpdates = updates.map((item) => UpdateOrgPathItemWriteSchema.parse(item));
    // 复用批内单一时间戳（对齐 Mongoose bulkWrite timestamps 语义），确保批内重复更新与固定时间同值更新的 numChangedRows 为 0。
    const updateTime = new Date();

    const executeUpdates = async (txExecutor: Kysely<OrgDatabase>): Promise<number> => {
      let modifiedCount = 0;
      for (const chunk of this.chunkBatch(parsedUpdates)) {
        for (const item of chunk) {
          const res = await txExecutor
            .updateTable(OrgTableName)
            .set({
              path: item.path,
              update_time: updateTime
            })
            .where('_id', '=', item.id)
            .where('team_id', '=', normalizedTeamId)
            .executeTakeFirst();
          modifiedCount += Number(res.numChangedRows ?? 0n);
        }
      }
      return modifiedCount;
    };

    // 即使外部未传事务，组织树移动仍需原子更新整棵子树路径，避免部分后代写入后中断造成树结构撕裂。
    return this.runWithTx({
      tx,
      executor,
      fn: executeUpdates
    });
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
      .deleteFrom(OrgTableName)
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
      .deleteFrom(OrgTableName)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }
}
