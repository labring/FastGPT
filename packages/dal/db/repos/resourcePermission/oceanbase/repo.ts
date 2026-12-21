import { sql, type ExpressionBuilder, type SqlBool } from 'kysely';
import z from 'zod';
import {
  createEntityId,
  EntityIdSchema,
  EntityIdStringSchema,
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import type { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { PerResourceTypeEnum as PerResourceTypeEnumValue } from '@fastgpt/global/support/permission/constant';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbTransactionOutcomeUnknownError,
  isDbTransientConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import {
  chunkOceanBaseByParamBudget,
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  extractOceanBaseDuplicateKeyName,
  OceanBaseRepositoryBase,
  parseOceanBaseIntegerColumn,
  sqlBitmaskHasAll,
  sqlBitmaskHasAny
} from '../../../oceanbase/base';
import { clampQueryLimit } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import { assertUniqueTeamCollaboratorTargets } from '../../_shared/resourcePermission';
import {
  ResourcePermissionCollaboratorIdWriteSchema,
  ResourcePermissionCollaboratorResourceItemReadSchema,
  ResourcePermissionCollaboratorWriteSchema,
  ResourcePermissionMemberRowReadSchema,
  ResourcePermissionPatchWriteSchema,
  ResourcePermissionReadSchema,
  ResourcePermissionRowMutationWriteSchema,
  ResourcePermissionSnapshotWriteSchema,
  ResourcePermissionTypeSchema,
  ResourcePermissionUpsertEntryWriteSchema,
  ResourcePermissionValueOnlyReadSchema,
  ResourcePermissionValueWriteSchema,
  resolveResourceTypeScopeFilter,
  type ResourcePermissionBitMatchMode,
  type ResourcePermissionCollaboratorIdInput,
  type ResourcePermissionCollaboratorIdOutput,
  type ResourcePermissionCollaboratorResourceItemDTO,
  type ResourcePermissionCollaboratorWriteInput,
  type ResourcePermissionDTO,
  type ResourcePermissionMemberBitsQuery,
  type ResourcePermissionMemberRowDTO,
  type ResourcePermissionPatchWriteInput,
  type ResourcePermissionRepository,
  type ResourcePermissionRowMutationWriteInput,
  type ResourcePermissionSnapshotWriteInput,
  type ResourcePermissionUpsertEntryWriteInput
} from '../repo.type';
import {
  ResourcePermissionTableName,
  type ResourcePermissionCollaboratorType,
  type ResourcePermissionDatabase,
  type ResourcePermissionOceanBaseRow
} from './table';

const RESOURCE_PERMISSION_CHUNK_SIZE = 1000;
const COLLABORATOR_QUERY_GROUP_MAX_SIZE = 500;
const COLLABORATOR_QUERY_PARAM_BUDGET = 750;
const DEFAULT_COLLABORATOR_PAGE_LIMIT = 500;
const MAX_COLLABORATOR_PAGE_LIMIT = 5000;
const MAX_OCEANBASE_DELETE_BATCH_LIMIT = 10_000;
const UNIQUE_RES_CLB_INDEX_NAME = 'fg_rp_uniq_res_clb';
const EMPTY_SENTINEL = '';
const EMPTY_BINARY_SENTINEL = Buffer.alloc(0);

const encodeBinaryKey = (value: string): Buffer =>
  value === EMPTY_SENTINEL ? EMPTY_BINARY_SENTINEL : Buffer.from(value, 'utf8');

const decodeBinaryKey = (raw: Buffer | string): string =>
  typeof raw === 'string'
    ? raw
    : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');

const RESOURCE_PERMISSION_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'resource_type',
  'resource_id',
  'resource_id_is_null',
  'resource_name',
  'collaborator_type',
  'collaborator_id',
  'permission'
] as const;

type ResourcePermissionSelectedRow = Omit<ResourcePermissionOceanBaseRow, 'resource_unique_name'>;

const CollaboratorResourceCursorSchema = z
  .object({ _id: EntityIdSchema })
  .transform((row) => row._id);

type ResolvedCollaborator = {
  type: ResourcePermissionCollaboratorType;
  id: string;
};

type CollaboratorIdGroup = {
  type: ResourcePermissionCollaboratorType;
  ids: string[];
};

const assertValidPermissionMask = (permissionMask: number): void => {
  if (!Number.isSafeInteger(permissionMask) || permissionMask <= 0) {
    throw new RangeError('Permission mask must be a positive safe integer');
  }
};

const resolveCollaboratorPrincipal = (
  collaborator: ResourcePermissionCollaboratorIdOutput
): ResolvedCollaborator => {
  if (collaborator.tmbId !== undefined) {
    return { type: 'tmb', id: collaborator.tmbId };
  }
  if (collaborator.groupId !== undefined) {
    return { type: 'group', id: collaborator.groupId };
  }
  return { type: 'org', id: collaborator.orgId };
};

const buildCollaboratorIdSpread = (
  collaboratorType: string,
  collaboratorId: string
): { tmbId?: string; groupId?: string; orgId?: string } => {
  if (collaboratorType === 'tmb') {
    return { tmbId: collaboratorId };
  }
  if (collaboratorType === 'group') {
    return { groupId: collaboratorId };
  }
  if (collaboratorType === 'org') {
    return { orgId: collaboratorId };
  }
  return {};
};

/** `resource_permissions` 领域仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseResourcePermissionRepository
  extends OceanBaseRepositoryBase<
    ResourcePermissionDatabase,
    typeof ResourcePermissionTableName,
    typeof ResourcePermissionReadSchema
  >
  implements ResourcePermissionRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ResourcePermissionTableName,
      readSchema: ResourcePermissionReadSchema,
      runtime
    });
  }

  private mapRow(row: ResourcePermissionSelectedRow) {
    const resourceId = decodeBinaryKey(row.resource_id);
    const resourceName = decodeBinaryKey(row.resource_name);
    return {
      _id: row._id,
      teamId: row.team_id,
      resourceType: row.resource_type,
      permission: parseOceanBaseIntegerColumn(row.permission),
      // 与 MongoDB 原始文档及 ReadSchema 保持一致：显式 null 透传 null，缺失字段省略属性。
      ...(resourceId !== EMPTY_SENTINEL
        ? { resourceId }
        : row.resource_id_is_null === 1
          ? { resourceId: null }
          : {}),
      ...(resourceName !== EMPTY_SENTINEL ? { resourceName } : {}),
      ...buildCollaboratorIdSpread(row.collaborator_type, row.collaborator_id)
    };
  }

  private mapMemberRow(row: {
    resource_id: Buffer | string;
    permission: number | string;
    collaborator_type: string;
    collaborator_id: string;
  }) {
    return {
      resourceId: decodeBinaryKey(row.resource_id),
      permission: parseOceanBaseIntegerColumn(row.permission),
      ...buildCollaboratorIdSpread(row.collaborator_type, row.collaborator_id)
    };
  }

  private normalizeOptionalResourceIdFilter(resourceId?: string): Buffer | null {
    if (resourceId === undefined || resourceId === EMPTY_SENTINEL) {
      return EMPTY_BINARY_SENTINEL;
    }
    const normalized = this.tryNormalizeId(resourceId);
    return normalized === null ? null : encodeBinaryKey(normalized);
  }

  private parseCollaboratorFilter(
    collaborator: ResourcePermissionCollaboratorIdInput
  ): ResolvedCollaborator | null {
    const parsed = ResourcePermissionCollaboratorIdWriteSchema.safeParse(collaborator);
    if (!parsed.success) {
      return null;
    }
    return resolveCollaboratorPrincipal(parsed.data);
  }

  private buildMemberIdentityGroups({
    tmbIds = [],
    groupIds = [],
    orgIds = [],
    maxGroupSize = RESOURCE_PERMISSION_CHUNK_SIZE
  }: {
    tmbIds?: readonly string[];
    groupIds?: readonly string[];
    orgIds?: readonly string[];
    maxGroupSize?: number;
  }): CollaboratorIdGroup[] {
    const groups: CollaboratorIdGroup[] = [];
    const validTmbs = toUniqueEntityIds(tmbIds);
    const validGroups = toUniqueEntityIds(groupIds);
    const validOrgs = toUniqueEntityIds(orgIds);

    for (const chunk of this.chunkBatch(validTmbs, maxGroupSize)) {
      groups.push({ type: 'tmb', ids: chunk });
    }
    for (const chunk of this.chunkBatch(validGroups, maxGroupSize)) {
      groups.push({ type: 'group', ids: chunk });
    }
    for (const chunk of this.chunkBatch(validOrgs, maxGroupSize)) {
      groups.push({ type: 'org', ids: chunk });
    }
    return groups;
  }

  private buildCollaboratorInputGroups(
    collaborators: readonly ResourcePermissionCollaboratorIdInput[],
    maxGroupSize = RESOURCE_PERMISSION_CHUNK_SIZE
  ): CollaboratorIdGroup[] {
    const tmbIds: string[] = [];
    const groupIds: string[] = [];
    const orgIds: string[] = [];

    for (const item of collaborators) {
      const parsed = ResourcePermissionCollaboratorIdWriteSchema.safeParse(item);
      if (!parsed.success) {
        continue;
      }
      const resolved = resolveCollaboratorPrincipal(parsed.data);
      if (resolved.type === 'tmb') {
        tmbIds.push(resolved.id);
      } else if (resolved.type === 'group') {
        groupIds.push(resolved.id);
      } else {
        orgIds.push(resolved.id);
      }
    }

    return this.buildMemberIdentityGroups({ tmbIds, groupIds, orgIds, maxGroupSize });
  }

  /**
   * 按总绑定参数预算（<= `DEFAULT_OCEANBASE_MAX_BIND_PARAMS`）双层切分 `OR × IN` 协作者组与资源 ID 批，
   * 避免多分支乘积触发 SeekDB 租户内存耗尽（`errno 4013`）或占位符上限。
   */
  private async forEachCollaboratorAndResourceBatch({
    collaboratorGroups,
    resourceIds,
    fixedParams,
    runBatch
  }: {
    collaboratorGroups: readonly CollaboratorIdGroup[];
    resourceIds: readonly string[];
    fixedParams: number;
    runBatch: (
      collabBatch: readonly CollaboratorIdGroup[],
      resourceChunk: readonly string[]
    ) => Promise<void>;
  }): Promise<void> {
    const collabBatches = chunkOceanBaseByParamBudget({
      items: collaboratorGroups,
      estimateParams: (group) => 1 + group.ids.length,
      maxParams: COLLABORATOR_QUERY_PARAM_BUDGET
    });

    for (const collabBatch of collabBatches) {
      const collabParams = collabBatch.reduce((sum, group) => sum + 1 + group.ids.length, 0);
      const resourceChunkSize = Math.max(
        1,
        Math.min(
          RESOURCE_PERMISSION_CHUNK_SIZE,
          DEFAULT_OCEANBASE_MAX_BIND_PARAMS - fixedParams - collabParams
        )
      );
      for (const resourceChunk of this.chunkBatch(resourceIds, resourceChunkSize)) {
        await runBatch(collabBatch, resourceChunk);
      }
    }
  }

  private buildCollaboratorGroupsCondition(
    eb: ExpressionBuilder<ResourcePermissionDatabase, typeof ResourcePermissionTableName>,
    groups: readonly CollaboratorIdGroup[]
  ) {
    const predicates = groups.map((group) =>
      group.ids.length === 1
        ? eb.and([
            eb('collaborator_type', '=', group.type),
            eb('collaborator_id', '=', group.ids[0]!)
          ])
        : eb.and([
            eb('collaborator_type', '=', group.type),
            eb('collaborator_id', 'in', [...group.ids])
          ])
    );
    return predicates.length === 1 ? predicates[0]! : eb.or(predicates);
  }

  private buildInsertRow({
    teamId,
    resourceType,
    resourceId = EMPTY_SENTINEL,
    resourceIdIsNull = 0,
    collaborator,
    permission
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceId?: string;
    resourceIdIsNull?: 0 | 1;
    collaborator: ResolvedCollaborator;
    permission: number;
  }): ResourcePermissionSelectedRow {
    return {
      _id: createEntityId(),
      team_id: teamId,
      resource_type: resourceType,
      resource_id: encodeBinaryKey(resourceId),
      resource_id_is_null: resourceIdIsNull,
      resource_name: EMPTY_BINARY_SENTINEL,
      collaborator_type: collaborator.type,
      collaborator_id: collaborator.id,
      permission
    };
  }

  private buildSnapshotRows({
    teamId,
    resourceType,
    resources
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resources: readonly ResourcePermissionSnapshotWriteInput[];
  }): {
    resourceIds: string[];
    rows: ResourcePermissionSelectedRow[];
  } {
    const snapshotMap = new Map<
      string,
      Array<{ collaborator: ResolvedCollaborator; permission: number }>
    >();
    for (const resource of resources) {
      const parsed = ResourcePermissionSnapshotWriteSchema.parse(resource);
      snapshotMap.set(
        parsed.resourceId,
        parsed.collaborators.map((collaborator) => ({
          collaborator: resolveCollaboratorPrincipal(collaborator),
          permission: collaborator.permission
        }))
      );
    }

    const resourceIds: string[] = [];
    const rows: ResourcePermissionSelectedRow[] = [];
    for (const [resourceId, collaborators] of snapshotMap.entries()) {
      resourceIds.push(resourceId);
      for (const item of collaborators) {
        rows.push(
          this.buildInsertRow({
            teamId,
            resourceType,
            resourceId,
            collaborator: item.collaborator,
            permission: item.permission
          })
        );
      }
    }

    return { resourceIds, rows };
  }

  private buildKeyTupleFilter(
    items: readonly { resourceId: string; collaborator: ResolvedCollaborator }[]
  ) {
    const tupleExpr = sql.join(
      items.map(
        (item) =>
          sql`(${encodeBinaryKey(item.resourceId)}, ${item.collaborator.type}, ${item.collaborator.id})`
      ),
      sql`, `
    );
    return sql<SqlBool>`(\`resource_id\`, \`collaborator_type\`, \`collaborator_id\`) IN (${tupleExpr})`;
  }

  // ---------------------------------------------------------------------------
  // Read Operations
  // ---------------------------------------------------------------------------

  async findByResource({
    teamId,
    resourceType,
    resourceId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceId?: string;
  } & DbReadOptions): Promise<ResourcePermissionDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedResourceId = this.normalizeOptionalResourceIdFilter(resourceId);
    if (normalizedTeamId === null || normalizedResourceId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(ResourcePermissionTableName)
      .select(RESOURCE_PERMISSION_SELECT_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('resource_type', '=', resourceType)
      .where('resource_id', '=', normalizedResourceId)
      .execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async listResourcePage({
    teamId,
    resourceType,
    resourceId,
    afterId,
    limit,
    tx,
    useReadReplica
  }: Parameters<ResourcePermissionRepository['listResourcePage']>[0]): Promise<{
    items: ResourcePermissionDTO[];
    nextCursor?: string;
  }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedResourceId = this.tryNormalizeId(resourceId);
    if (normalizedTeamId === null || normalizedResourceId === null) {
      return { items: [] };
    }

    let normalizedAfterId: string | undefined;
    if (afterId !== undefined) {
      if (!isValidEntityId(afterId)) {
        throw new RangeError(`Invalid keyset cursor id: ${afterId}`);
      }
      normalizedAfterId = normalizeEntityId(afterId);
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_COLLABORATOR_PAGE_LIMIT,
      maxLimit: MAX_COLLABORATOR_PAGE_LIMIT
    });

    const rawRows = await executor
      .selectFrom(ResourcePermissionTableName)
      .select(RESOURCE_PERMISSION_SELECT_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('resource_type', '=', resourceType)
      .where('resource_id', '=', encodeBinaryKey(normalizedResourceId))
      .$if(normalizedAfterId !== undefined, (qb) => qb.where('_id', '>', normalizedAfterId!))
      .orderBy('_id', 'asc')
      .limit(safeLimit + 1)
      .execute();

    const hasMore = rawRows.length > safeLimit;
    const pageRawRows = hasMore ? rawRows.slice(0, safeLimit) : rawRows;

    let nextCursor: string | undefined;
    if (hasMore && pageRawRows.length > 0) {
      const tailRaw = pageRawRows[pageRawRows.length - 1];
      if (tailRaw !== undefined) {
        const parsedCursor = CollaboratorResourceCursorSchema.safeParse(tailRaw);
        if (parsedCursor.success) {
          nextCursor = parsedCursor.data;
        }
      }
    }

    return {
      items: this.parseList(pageRawRows.map((row) => this.mapRow(row))),
      ...(nextCursor !== undefined ? { nextCursor } : {})
    };
  }

  async findByResourceIds({
    teamId,
    resourceType,
    resourceIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceIds: readonly string[];
  } & DbReadOptions): Promise<ResourcePermissionDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validResourceIds = toUniqueEntityIds(resourceIds);
    if (normalizedTeamId === null || validResourceIds.length === 0) {
      return [];
    }

    const parsedRows: ResourcePermissionDTO[] = [];
    for (const chunk of this.chunkBatch(validResourceIds, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      const encodedChunk = chunk.map(encodeBinaryKey);
      const rows = await executor
        .selectFrom(ResourcePermissionTableName)
        .select(RESOURCE_PERMISSION_SELECT_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('resource_type', '=', resourceType)
        .where(
          'resource_id',
          encodedChunk.length === 1 ? '=' : 'in',
          encodedChunk.length === 1 ? encodedChunk[0]! : encodedChunk
        )
        .execute();

      for (const item of this.parseList(rows.map((row) => this.mapRow(row)))) {
        parsedRows.push(item);
      }
    }

    return parsedRows;
  }

  async findByResourceIdsAndCollaborators({
    teamId,
    resourceType,
    resourceIds,
    collaborators,
    tx,
    useReadReplica
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceIds: readonly string[];
    collaborators: readonly ResourcePermissionCollaboratorIdInput[];
  } & DbReadOptions): Promise<ResourcePermissionMemberRowDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validResourceIds = toUniqueEntityIds(resourceIds);
    const collaboratorGroups = this.buildCollaboratorInputGroups(
      collaborators,
      COLLABORATOR_QUERY_GROUP_MAX_SIZE
    );
    if (
      normalizedTeamId === null ||
      validResourceIds.length === 0 ||
      collaboratorGroups.length === 0
    ) {
      return [];
    }

    const parsedRows: ResourcePermissionMemberRowDTO[] = [];
    await this.forEachCollaboratorAndResourceBatch({
      collaboratorGroups,
      resourceIds: validResourceIds,
      fixedParams: 2,
      runBatch: async (collabBatch, chunk) => {
        const encodedChunk = chunk.map(encodeBinaryKey);
        const rows = await executor
          .selectFrom(ResourcePermissionTableName)
          .select(['resource_id', 'permission', 'collaborator_type', 'collaborator_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('resource_type', '=', resourceType)
          .where((eb) => this.buildCollaboratorGroupsCondition(eb, collabBatch))
          .where(
            'resource_id',
            encodedChunk.length === 1 ? '=' : 'in',
            encodedChunk.length === 1 ? encodedChunk[0]! : encodedChunk
          )
          .execute();

        for (const item of this.parseList(
          rows.map((row) => this.mapMemberRow(row)),
          ResourcePermissionMemberRowReadSchema
        )) {
          parsedRows.push(item);
        }
      }
    });

    return parsedRows;
  }

  async findByResourceIdsWithAnyPermissionBits({
    teamId,
    resourceType,
    resourceIds,
    tmbId,
    groupIds,
    orgIds,
    permissionMask,
    tx,
    useReadReplica
  }: ResourcePermissionMemberBitsQuery & DbReadOptions): Promise<ResourcePermissionMemberRowDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    assertValidPermissionMask(permissionMask);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validResourceIds = toUniqueEntityIds(resourceIds);
    const collaboratorGroups = this.buildMemberIdentityGroups({
      tmbIds: tmbId === undefined ? [] : [tmbId],
      groupIds,
      orgIds,
      maxGroupSize: COLLABORATOR_QUERY_GROUP_MAX_SIZE
    });
    if (
      normalizedTeamId === null ||
      validResourceIds.length === 0 ||
      collaboratorGroups.length === 0
    ) {
      return [];
    }

    const parsedRows: ResourcePermissionMemberRowDTO[] = [];
    await this.forEachCollaboratorAndResourceBatch({
      collaboratorGroups,
      resourceIds: validResourceIds,
      fixedParams: 3,
      runBatch: async (collabBatch, chunk) => {
        const encodedChunk = chunk.map(encodeBinaryKey);
        const rows = await executor
          .selectFrom(ResourcePermissionTableName)
          .select(['resource_id', 'permission', 'collaborator_type', 'collaborator_id'])
          .where('resource_type', '=', resourceType)
          .where('team_id', '=', normalizedTeamId)
          .where((eb) => this.buildCollaboratorGroupsCondition(eb, collabBatch))
          .where(sqlBitmaskHasAny('permission', permissionMask))
          .where(
            'resource_id',
            encodedChunk.length === 1 ? '=' : 'in',
            encodedChunk.length === 1 ? encodedChunk[0]! : encodedChunk
          )
          .execute();

        for (const item of this.parseList(
          rows.map((row) => this.mapMemberRow(row)),
          ResourcePermissionMemberRowReadSchema
        )) {
          parsedRows.push(item);
        }
      }
    });

    return parsedRows;
  }

  async findDistinctResourceIdsWithAnyPermissionBits({
    teamId,
    resourceType,
    resourceIds,
    tmbId,
    groupIds,
    orgIds,
    permissionMask,
    tx,
    useReadReplica
  }: ResourcePermissionMemberBitsQuery & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    assertValidPermissionMask(permissionMask);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validResourceIds = toUniqueEntityIds(resourceIds);
    const collaboratorGroups = this.buildMemberIdentityGroups({
      tmbIds: tmbId === undefined ? [] : [tmbId],
      groupIds,
      orgIds,
      maxGroupSize: COLLABORATOR_QUERY_GROUP_MAX_SIZE
    });
    if (
      normalizedTeamId === null ||
      validResourceIds.length === 0 ||
      collaboratorGroups.length === 0
    ) {
      return [];
    }

    const matchedIds = new Set<string>();
    await this.forEachCollaboratorAndResourceBatch({
      collaboratorGroups,
      resourceIds: validResourceIds,
      fixedParams: 3,
      runBatch: async (collabBatch, chunk) => {
        const encodedChunk = chunk.map(encodeBinaryKey);
        const rows = await executor
          .selectFrom(ResourcePermissionTableName)
          .select('resource_id')
          .distinct()
          .where('resource_type', '=', resourceType)
          .where('team_id', '=', normalizedTeamId)
          .where((eb) => this.buildCollaboratorGroupsCondition(eb, collabBatch))
          .where(sqlBitmaskHasAny('permission', permissionMask))
          .where(
            'resource_id',
            encodedChunk.length === 1 ? '=' : 'in',
            encodedChunk.length === 1 ? encodedChunk[0]! : encodedChunk
          )
          .execute();

        for (const row of rows) {
          const resourceId = decodeBinaryKey(row.resource_id);
          if (resourceId.length > 0) {
            matchedIds.add(normalizeEntityId(resourceId));
          }
        }
      }
    });

    return Array.from(matchedIds);
  }

  async findDistinctResourceIdsByCollaborators({
    teamId,
    resourceType,
    tmbId,
    groupIds,
    orgIds,
    roleMask,
    bitMatchMode = 'any',
    tx,
    useReadReplica
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    tmbId?: string;
    groupIds?: readonly string[];
    orgIds?: readonly string[];
    roleMask?: number;
    bitMatchMode?: ResourcePermissionBitMatchMode;
  } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    if (roleMask !== undefined) {
      assertValidPermissionMask(roleMask);
    }

    const normalizedTeamId = this.tryNormalizeId(teamId);
    const collaboratorGroups = this.buildMemberIdentityGroups({
      tmbIds: tmbId !== undefined ? [tmbId] : [],
      groupIds: groupIds ?? [],
      orgIds: orgIds ?? []
    });
    if (normalizedTeamId === null || collaboratorGroups.length === 0) {
      return [];
    }

    const matchedIds = new Set<string>();
    for (const group of collaboratorGroups) {
      const rows = await executor
        .selectFrom(ResourcePermissionTableName)
        .select('resource_id')
        .distinct()
        .where('team_id', '=', normalizedTeamId)
        .where('collaborator_type', '=', group.type)
        .where(
          'collaborator_id',
          group.ids.length === 1 ? '=' : 'in',
          group.ids.length === 1 ? group.ids[0]! : group.ids
        )
        .where('resource_type', '=', resourceType)
        .where(sql<SqlBool>`OCTET_LENGTH(\`resource_id\`) > 0`)
        .$if(roleMask !== undefined, (qb) =>
          qb.where(
            bitMatchMode === 'all'
              ? sqlBitmaskHasAll('permission', roleMask!)
              : sqlBitmaskHasAny('permission', roleMask!)
          )
        )
        .execute();
      for (const row of rows) {
        matchedIds.add(normalizeEntityId(decodeBinaryKey(row.resource_id)));
      }
    }

    return Array.from(matchedIds);
  }

  async findByTeam({
    teamId,
    resourceType,
    tx,
    useReadReplica
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
  } & DbReadOptions): Promise<ResourcePermissionDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(ResourcePermissionTableName)
      .select(RESOURCE_PERMISSION_SELECT_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('resource_type', '=', resourceType)
      .where((eb) =>
        eb.or([
          sql<SqlBool>`OCTET_LENGTH(\`resource_id\`) > 0`,
          eb('resource_id_is_null', '=', 1),
          sql<SqlBool>`OCTET_LENGTH(\`resource_name\`) > 0`
        ])
      )
      .execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async findPermission({
    teamId,
    resourceType,
    resourceId,
    collaborator,
    tx,
    useReadReplica
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceId?: string;
    collaborator: ResourcePermissionCollaboratorIdInput;
  } & DbReadOptions): Promise<number | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedResourceId = this.normalizeOptionalResourceIdFilter(resourceId);
    const parsedCollaborator = this.parseCollaboratorFilter(collaborator);
    if (normalizedTeamId === null || normalizedResourceId === null || parsedCollaborator === null) {
      return null;
    }

    const row = await executor
      .selectFrom(ResourcePermissionTableName)
      .select(['_id', 'permission'])
      .where('team_id', '=', normalizedTeamId)
      .where('resource_type', '=', resourceType)
      .where('resource_id', '=', normalizedResourceId)
      .where('collaborator_type', '=', parsedCollaborator.type)
      .where('collaborator_id', '=', parsedCollaborator.id)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    return this.parseRow(
      { _id: row._id, permission: parseOceanBaseIntegerColumn(row.permission) },
      ResourcePermissionValueOnlyReadSchema
    ).permission;
  }

  async findByCollaborators({
    teamId,
    resourceType,
    resourceId,
    collaborators,
    tx,
    useReadReplica
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceId?: string;
    collaborators: readonly ResourcePermissionCollaboratorIdInput[];
  } & DbReadOptions): Promise<ResourcePermissionDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedResourceId = this.normalizeOptionalResourceIdFilter(resourceId);
    const collaboratorGroups = this.buildCollaboratorInputGroups(collaborators);
    if (
      normalizedTeamId === null ||
      normalizedResourceId === null ||
      collaboratorGroups.length === 0
    ) {
      return [];
    }

    const parsedRows: ResourcePermissionDTO[] = [];
    for (const group of collaboratorGroups) {
      const rows = await executor
        .selectFrom(ResourcePermissionTableName)
        .select(RESOURCE_PERMISSION_SELECT_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('resource_type', '=', resourceType)
        .where('resource_id', '=', normalizedResourceId)
        .where('collaborator_type', '=', group.type)
        .where(
          'collaborator_id',
          group.ids.length === 1 ? '=' : 'in',
          group.ids.length === 1 ? group.ids[0]! : group.ids
        )
        .execute();

      for (const item of this.parseList(rows.map((row) => this.mapRow(row)))) {
        parsedRows.push(item);
      }
    }

    return parsedRows;
  }

  async findCollaboratorResourcePage({
    teamId,
    collaborator,
    resourceType,
    afterId,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    collaborator: ResourcePermissionCollaboratorIdInput;
    resourceType: PerResourceTypeEnum;
    afterId?: string;
    limit: number;
  } & DbReadOptions): Promise<{
    items: ResourcePermissionCollaboratorResourceItemDTO[];
    nextCursor?: string;
  }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const parsedCollaborator = this.parseCollaboratorFilter(collaborator);
    if (normalizedTeamId === null || parsedCollaborator === null) {
      return { items: [] };
    }

    let normalizedAfterId: string | undefined;
    if (afterId !== undefined) {
      if (!isValidEntityId(afterId)) {
        throw new RangeError(`Invalid keyset cursor id: ${afterId}`);
      }
      normalizedAfterId = normalizeEntityId(afterId);
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_COLLABORATOR_PAGE_LIMIT,
      maxLimit: MAX_COLLABORATOR_PAGE_LIMIT
    });

    const rawRows = await executor
      .selectFrom(ResourcePermissionTableName)
      .select(['_id', 'resource_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('collaborator_type', '=', parsedCollaborator.type)
      .where('collaborator_id', '=', parsedCollaborator.id)
      .where('resource_type', '=', resourceType)
      .where(sql<SqlBool>`OCTET_LENGTH(\`resource_id\`) > 0`)
      .$if(normalizedAfterId !== undefined, (qb) => qb.where('_id', '>', normalizedAfterId!))
      .orderBy('_id', 'asc')
      .limit(safeLimit + 1)
      .execute();

    const hasMore = rawRows.length > safeLimit;
    const pageRawRows = hasMore ? rawRows.slice(0, safeLimit) : rawRows;

    let nextCursor: string | undefined;
    if (hasMore && pageRawRows.length > 0) {
      const tailRaw = pageRawRows[pageRawRows.length - 1];
      if (tailRaw !== undefined) {
        const parsedCursor = CollaboratorResourceCursorSchema.safeParse(tailRaw);
        if (parsedCursor.success) {
          nextCursor = parsedCursor.data;
        }
      }
    }

    return {
      items: this.parseList(
        pageRawRows.map((row) => ({
          id: row._id,
          resourceId: decodeBinaryKey(row.resource_id)
        })),
        ResourcePermissionCollaboratorResourceItemReadSchema
      ),
      ...(nextCursor !== undefined ? { nextCursor } : {})
    };
  }

  async listByTeamAndTmbs({
    teamId,
    tmbIds,
    resourceTypes,
    resourceIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbIds: readonly string[];
    resourceTypes?: readonly PerResourceTypeEnum[];
    resourceIds?: readonly string[];
  } & DbReadOptions): Promise<ResourcePermissionDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validTmbIds = toUniqueEntityIds(tmbIds);
    if (normalizedTeamId === null || validTmbIds.length === 0) {
      return [];
    }

    const uniqueResourceTypes =
      resourceTypes !== undefined ? Array.from(new Set(resourceTypes)) : undefined;
    if (uniqueResourceTypes !== undefined && uniqueResourceTypes.length === 0) {
      return [];
    }

    const validResourceIds = resourceIds !== undefined ? toUniqueEntityIds(resourceIds) : undefined;
    if (validResourceIds !== undefined && validResourceIds.length === 0) {
      return [];
    }

    const fixedParams = 2 + (uniqueResourceTypes?.length ?? 0);
    const tmbChunkSize =
      validResourceIds !== undefined
        ? Math.max(
            1,
            Math.min(
              RESOURCE_PERMISSION_CHUNK_SIZE,
              Math.floor((DEFAULT_OCEANBASE_MAX_BIND_PARAMS - fixedParams) / 2)
            )
          )
        : Math.max(
            1,
            Math.min(
              RESOURCE_PERMISSION_CHUNK_SIZE,
              DEFAULT_OCEANBASE_MAX_BIND_PARAMS - fixedParams
            )
          );

    const parsedRows: ResourcePermissionDTO[] = [];
    for (const tmbChunk of this.chunkBatch(validTmbIds, tmbChunkSize)) {
      const resourceIdChunks =
        validResourceIds !== undefined
          ? this.chunkBatch(
              validResourceIds,
              Math.max(
                1,
                Math.min(
                  RESOURCE_PERMISSION_CHUNK_SIZE,
                  DEFAULT_OCEANBASE_MAX_BIND_PARAMS - fixedParams - tmbChunk.length
                )
              )
            )
          : [undefined];
      for (const resChunk of resourceIdChunks) {
        const rows = await executor
          .selectFrom(ResourcePermissionTableName)
          .select(RESOURCE_PERMISSION_SELECT_COLUMNS)
          .where('team_id', '=', normalizedTeamId)
          .where('collaborator_type', '=', 'tmb')
          .where(
            'collaborator_id',
            tmbChunk.length === 1 ? '=' : 'in',
            tmbChunk.length === 1 ? tmbChunk[0]! : tmbChunk
          )
          .$if(uniqueResourceTypes !== undefined, (qb) =>
            qb.where(
              'resource_type',
              uniqueResourceTypes!.length === 1 ? '=' : 'in',
              uniqueResourceTypes!.length === 1 ? uniqueResourceTypes![0]! : uniqueResourceTypes!
            )
          )
          .$if(resChunk !== undefined, (qb) => {
            const encodedResChunk = resChunk!.map(encodeBinaryKey);
            return qb.where(
              'resource_id',
              encodedResChunk.length === 1 ? '=' : 'in',
              encodedResChunk.length === 1 ? encodedResChunk[0]! : encodedResChunk
            );
          })
          .execute();
        for (const item of this.parseList(rows.map((row) => this.mapRow(row)))) {
          parsedRows.push(item);
        }
      }
    }

    return parsedRows;
  }

  async listOrgRowsByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<ResourcePermissionDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(ResourcePermissionTableName)
      .select(RESOURCE_PERMISSION_SELECT_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('collaborator_type', '=', 'org')
      .execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async findDistinctTeamIdsByCollaborator({
    collaborator,
    resourceType,
    resourceIds,
    tx,
    useReadReplica
  }: {
    collaborator: ResourcePermissionCollaboratorIdInput;
    resourceType: PerResourceTypeEnum;
    resourceIds?: readonly string[];
  } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const parsedCollaborator = this.parseCollaboratorFilter(collaborator);
    if (parsedCollaborator === null) {
      return [];
    }

    if (resourceIds === undefined) {
      const rows = await executor
        .selectFrom(ResourcePermissionTableName)
        .select('team_id')
        .distinct()
        .where('collaborator_type', '=', parsedCollaborator.type)
        .where('collaborator_id', '=', parsedCollaborator.id)
        .where('resource_type', '=', resourceType)
        .execute();

      return toUniqueEntityIds(rows.map((row) => row.team_id));
    }

    const validResourceIds = toUniqueEntityIds(resourceIds);
    if (validResourceIds.length === 0) {
      return [];
    }

    const matchedTeamIds = new Set<string>();
    for (const chunk of this.chunkBatch(validResourceIds, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      const encodedChunk = chunk.map(encodeBinaryKey);
      const rows = await executor
        .selectFrom(ResourcePermissionTableName)
        .select('team_id')
        .distinct()
        .where('collaborator_type', '=', parsedCollaborator.type)
        .where('collaborator_id', '=', parsedCollaborator.id)
        .where('resource_type', '=', resourceType)
        .where(
          'resource_id',
          encodedChunk.length === 1 ? '=' : 'in',
          encodedChunk.length === 1 ? encodedChunk[0]! : encodedChunk
        )
        .execute();

      for (const id of toUniqueEntityIds(rows.map((row) => row.team_id))) {
        matchedTeamIds.add(id);
      }
    }

    return Array.from(matchedTeamIds);
  }

  // ---------------------------------------------------------------------------
  // Write Operations
  // ---------------------------------------------------------------------------

  async upsertCollaborator({
    teamId,
    resourceType,
    resourceId,
    collaborator,
    permission,
    tx
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceId?: string;
    collaborator: ResourcePermissionCollaboratorIdInput;
    permission: number;
  } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const parsedType = ResourcePermissionTypeSchema.parse(resourceType);
    const parsedPermission = ResourcePermissionValueWriteSchema.parse(permission);
    const resolvedCollaborator = resolveCollaboratorPrincipal(
      ResourcePermissionCollaboratorIdWriteSchema.parse(collaborator)
    );
    const hasResourceId = resourceId !== undefined && resourceId !== EMPTY_SENTINEL;
    const normalizedResourceId = hasResourceId
      ? EntityIdStringSchema.parse(resourceId)
      : EMPTY_SENTINEL;

    // 保留首行 this.db(tx) 校验并透传 executor（base.ts upsertRow 不接受 executor）。
    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(ResourcePermissionTableName)
          .values(
            this.buildInsertRow({
              teamId: normalizedTeamId,
              resourceType: parsedType,
              resourceId: normalizedResourceId,
              // 团队级首次 upsert 写入显式 null 存在性标记；冲突更新不覆写该列，保留 replaceTeam 缺失态。
              resourceIdIsNull: hasResourceId ? 0 : 1,
              collaborator: resolvedCollaborator,
              permission: parsedPermission
            })
          )
          .onDuplicateKeyUpdate({
            permission: parsedPermission
          })
          .executeTakeFirst(),
      { table: ResourcePermissionTableName, constraint: UNIQUE_RES_CLB_INDEX_NAME }
    );
  }

  async upsertResourceCollaborators({
    teamId,
    resourceType,
    entries,
    tx
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    entries: readonly ResourcePermissionUpsertEntryWriteInput[];
  } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const parsedType = ResourcePermissionTypeSchema.parse(resourceType);
    if (entries.length === 0) {
      return;
    }

    const dedupedByKey = new Map<
      string,
      {
        resourceId: string;
        collaborator: ResolvedCollaborator;
        permission: number;
      }
    >();
    for (const entry of entries) {
      const parsed = ResourcePermissionUpsertEntryWriteSchema.parse(entry);
      const collaborator = resolveCollaboratorPrincipal(parsed.collaborator);
      dedupedByKey.set(`${parsed.resourceId}:${collaborator.type}:${collaborator.id}`, {
        resourceId: parsed.resourceId,
        collaborator,
        permission: parsed.permission
      });
    }

    // 确定性 UTF-8 字节序排序避免并发批量 upsert 交叉加锁引发死锁，并与 utf8mb4_bin 保持一致。
    const sortedEntries = Array.from(dedupedByKey.values()).sort((a, b) => {
      const resCmp = compareOceanBaseUtf8(a.resourceId, b.resourceId);
      if (resCmp !== 0) return resCmp;
      const typeCmp = compareOceanBaseUtf8(a.collaborator.type, b.collaborator.type);
      if (typeCmp !== 0) return typeCmp;
      return compareOceanBaseUtf8(a.collaborator.id, b.collaborator.id);
    });

    const rows = sortedEntries.map((item) =>
      this.buildInsertRow({
        teamId: normalizedTeamId,
        resourceType: parsedType,
        resourceId: item.resourceId,
        collaborator: item.collaborator,
        permission: item.permission
      })
    );

    for (const chunk of this.chunkBatch(rows, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      await this.withUniqueConflict(
        () =>
          executor
            .insertInto(ResourcePermissionTableName)
            .values(chunk)
            .onDuplicateKeyUpdate({
              permission: sql`VALUES(\`permission\`)`
            })
            .execute(),
        { table: ResourcePermissionTableName, constraint: UNIQUE_RES_CLB_INDEX_NAME }
      );
    }
  }

  async insertResources({
    teamId,
    resourceType,
    resources,
    tx
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resources: readonly ResourcePermissionSnapshotWriteInput[];
  } & DbWriteOptions): Promise<number> {
    const _executor = this.db(tx);
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const parsedType = ResourcePermissionTypeSchema.parse(resourceType);
    if (resources.length === 0) {
      return 0;
    }

    const { rows } = this.buildSnapshotRows({
      teamId: normalizedTeamId,
      resourceType: parsedType,
      resources
    });
    if (rows.length === 0) {
      return 0;
    }

    return this.insertChunked({
      rows,
      chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
      tx
    });
  }

  async replaceResource({
    teamId,
    resourceType,
    resourceId,
    collaborators,
    tx
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceId: string;
    collaborators: readonly ResourcePermissionCollaboratorWriteInput[];
    tx: DbSession;
  }): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    if (tx === undefined) {
      throw new DbConfigurationError(
        'ResourcePermissionRepository.replaceResource requires an active transaction'
      );
    }
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const parsedType = ResourcePermissionTypeSchema.parse(resourceType);
    const normalizedResourceId = EntityIdStringSchema.parse(resourceId);
    const rows = collaborators.map((collaborator) => {
      const parsed = ResourcePermissionCollaboratorWriteSchema.parse(collaborator);
      return this.buildInsertRow({
        teamId: normalizedTeamId,
        resourceType: parsedType,
        resourceId: normalizedResourceId,
        collaborator: resolveCollaboratorPrincipal(parsed),
        permission: parsed.permission
      });
    });

    await writeTx.run(async (executor, activeTx) => {
      await executor
        .deleteFrom(ResourcePermissionTableName)
        .where('team_id', '=', normalizedTeamId)
        .where('resource_type', '=', parsedType)
        .where('resource_id', '=', encodeBinaryKey(normalizedResourceId))
        .execute();

      if (rows.length === 0) {
        return;
      }

      await this.insertChunked({
        rows,
        chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
        tx: activeTx
      });
    });
  }

  async replaceResources({
    teamId,
    resourceType,
    resources,
    tx
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resources: readonly ResourcePermissionSnapshotWriteInput[];
    tx: DbSession;
  }): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    if (tx === undefined) {
      throw new DbConfigurationError(
        'ResourcePermissionRepository.replaceResources requires an active transaction'
      );
    }
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const parsedType = ResourcePermissionTypeSchema.parse(resourceType);
    if (resources.length === 0) {
      return;
    }

    const { resourceIds, rows } = this.buildSnapshotRows({
      teamId: normalizedTeamId,
      resourceType: parsedType,
      resources
    });

    await writeTx.run(async (executor, activeTx) => {
      for (const chunk of this.chunkBatch(resourceIds, RESOURCE_PERMISSION_CHUNK_SIZE)) {
        const encodedChunk = chunk.map(encodeBinaryKey);
        await executor
          .deleteFrom(ResourcePermissionTableName)
          .where('team_id', '=', normalizedTeamId)
          .where('resource_type', '=', parsedType)
          .where(
            'resource_id',
            encodedChunk.length === 1 ? '=' : 'in',
            encodedChunk.length === 1 ? encodedChunk[0]! : encodedChunk
          )
          .execute();
      }

      if (rows.length === 0) {
        return;
      }

      await this.insertChunked({
        rows,
        chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
        tx: activeTx
      });
    });
  }

  async replaceTeam({
    teamId,
    collaborators,
    tx
  }: {
    teamId: string;
    collaborators: readonly ResourcePermissionCollaboratorWriteInput[];
    tx: DbSession;
  }): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    if (tx === undefined) {
      throw new DbConfigurationError(
        'ResourcePermissionRepository.replaceTeam requires an active transaction'
      );
    }
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const parsedCollaborators = collaborators.map((collaborator) =>
      ResourcePermissionCollaboratorWriteSchema.parse(collaborator)
    );
    // 在开启写入/删除旧团队快照前按归一化主体判重，与 MongoDB 统一在删除前抛 DbUniqueConflictError。
    assertUniqueTeamCollaboratorTargets(parsedCollaborators);
    const rows = parsedCollaborators.map((parsed) =>
      this.buildInsertRow({
        teamId: normalizedTeamId,
        resourceType: PerResourceTypeEnumValue.team,
        collaborator: resolveCollaboratorPrincipal(parsed),
        permission: parsed.permission
      })
    );

    await writeTx.run(async (executor, activeTx) => {
      await executor
        .deleteFrom(ResourcePermissionTableName)
        .where('team_id', '=', normalizedTeamId)
        .where('resource_type', '=', PerResourceTypeEnumValue.team)
        .where('resource_id', '=', EMPTY_BINARY_SENTINEL)
        .execute();

      if (rows.length === 0) {
        return;
      }

      await this.insertChunked({
        rows,
        chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
        tx: activeTx
      });
    });
  }

  async patchResources({
    teamId,
    resourceType,
    patches,
    tx
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    patches: readonly ResourcePermissionPatchWriteInput[];
    tx: DbSession;
  }): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    if (tx === undefined) {
      throw new DbConfigurationError(
        'ResourcePermissionRepository.patchResources requires an active transaction'
      );
    }
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const parsedType = ResourcePermissionTypeSchema.parse(resourceType);
    if (patches.length === 0) {
      return;
    }

    const patchesByKey = new Map<
      string,
      {
        resourceId: string;
        collaborator: ResolvedCollaborator;
        action: 'insert' | 'update' | 'delete';
        permission?: number;
      }
    >();
    for (const patch of patches) {
      const parsed = ResourcePermissionPatchWriteSchema.parse(patch);
      const collaborator = resolveCollaboratorPrincipal(parsed.collaborator);
      patchesByKey.set(`${parsed.resourceId}:${collaborator.type}:${collaborator.id}`, {
        resourceId: parsed.resourceId,
        collaborator,
        action: parsed.action,
        ...(parsed.action !== 'delete' ? { permission: parsed.permission } : {})
      });
    }

    const deleteItems: Array<{ resourceId: string; collaborator: ResolvedCollaborator }> = [];
    const updatesByPermission = new Map<
      number,
      Array<{ resourceId: string; collaborator: ResolvedCollaborator }>
    >();
    const insertRows: ResourcePermissionSelectedRow[] = [];

    for (const item of patchesByKey.values()) {
      if (item.action === 'delete') {
        deleteItems.push({ resourceId: item.resourceId, collaborator: item.collaborator });
        continue;
      }
      if (item.action === 'insert') {
        insertRows.push(
          this.buildInsertRow({
            teamId: normalizedTeamId,
            resourceType: parsedType,
            resourceId: item.resourceId,
            collaborator: item.collaborator,
            permission: item.permission!
          })
        );
        continue;
      }

      const permissionVal = item.permission!;
      let bucket = updatesByPermission.get(permissionVal);
      if (bucket === undefined) {
        bucket = [];
        updatesByPermission.set(permissionVal, bucket);
      }
      bucket.push({ resourceId: item.resourceId, collaborator: item.collaborator });
    }

    await writeTx.run(async (executor) => {
      // 1. Delete 阶段（按 3 参数/元组计入总绑定参数预算 <= DEFAULT_OCEANBASE_MAX_BIND_PARAMS）
      for (const chunk of chunkOceanBaseByParamBudget({
        items: deleteItems,
        estimateParams: () => 3,
        maxParams: DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 4
      })) {
        await executor
          .deleteFrom(ResourcePermissionTableName)
          .where('team_id', '=', normalizedTeamId)
          .where('resource_type', '=', parsedType)
          .$if(chunk.length === 1, (qb) =>
            qb
              .where('resource_id', '=', encodeBinaryKey(chunk[0]!.resourceId))
              .where('collaborator_type', '=', chunk[0]!.collaborator.type)
              .where('collaborator_id', '=', chunk[0]!.collaborator.id)
          )
          .$if(chunk.length > 1, (qb) => qb.where(this.buildKeyTupleFilter(chunk)))
          .execute();
      }

      // 2. Update 阶段（按 permission 分桶并按参数预算批量更新，核对匹配行数，缺失则转可重试事务冲突）
      for (const [permissionVal, items] of updatesByPermission.entries()) {
        for (const chunk of chunkOceanBaseByParamBudget({
          items,
          estimateParams: () => 3,
          maxParams: DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 4
        })) {
          const result = await executor
            .updateTable(ResourcePermissionTableName)
            .set({ permission: permissionVal })
            .where('team_id', '=', normalizedTeamId)
            .where('resource_type', '=', parsedType)
            .$if(chunk.length === 1, (qb) =>
              qb
                .where('resource_id', '=', encodeBinaryKey(chunk[0]!.resourceId))
                .where('collaborator_type', '=', chunk[0]!.collaborator.type)
                .where('collaborator_id', '=', chunk[0]!.collaborator.id)
            )
            .$if(chunk.length > 1, (qb) => qb.where(this.buildKeyTupleFilter(chunk)))
            .executeTakeFirst();

          if (Number(result.numUpdatedRows ?? 0n) !== chunk.length) {
            throw new DbTransactionConflictError(
              new Error('Resource permission update matched fewer rows than expected')
            );
          }
        }
      }

      // 3. Insert 阶段（精准区分业务唯一键冲突与主键/未知异常）
      try {
        for (const chunk of this.chunkBatch(insertRows, RESOURCE_PERMISSION_CHUNK_SIZE)) {
          await executor.insertInto(ResourcePermissionTableName).values(chunk).execute();
        }
      } catch (error) {
        if (isDbTransactionOutcomeUnknownError(error)) {
          throw error;
        }
        if (isDbTransientConflictError(error)) {
          throw new DbTransactionConflictError(error, 'Resource permission patch write conflict');
        }
        if (
          this.isUniqueConflictOnKey({
            error,
            keyNames: [UNIQUE_RES_CLB_INDEX_NAME]
          })
        ) {
          throw new DbTransactionConflictError(error, 'Resource permission patch insert conflict');
        }
        if (isDbUniqueConflictError(error)) {
          throw new DbUniqueConflictError({
            table: this.tableName,
            constraint: extractOceanBaseDuplicateKeyName(error),
            cause: error
          });
        }
        throw error;
      }
    });
  }

  async applyRowMutations({
    teamId,
    operations,
    tx
  }: {
    teamId: string;
    operations: readonly ResourcePermissionRowMutationWriteInput[];
    tx: DbSession;
  }): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    if (tx === undefined) {
      throw new DbConfigurationError(
        'ResourcePermissionRepository.applyRowMutations requires an active transaction'
      );
    }
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    if (operations.length === 0) {
      return;
    }

    const parsedOps = operations.map((op) => ResourcePermissionRowMutationWriteSchema.parse(op));

    await writeTx.run(async (executor) => {
      const flushPendingDeletes = async (deleteIds: string[]) => {
        if (deleteIds.length === 0) {
          return;
        }
        for (const chunk of this.chunkBatch(deleteIds, RESOURCE_PERMISSION_CHUNK_SIZE)) {
          await executor
            .deleteFrom(ResourcePermissionTableName)
            .where('team_id', '=', normalizedTeamId)
            .where('_id', chunk.length === 1 ? '=' : 'in', chunk.length === 1 ? chunk[0]! : chunk)
            .execute();
        }
        deleteIds.length = 0;
      };

      const pendingDeleteIds: string[] = [];
      for (const op of parsedOps) {
        if (op.action === 'delete') {
          pendingDeleteIds.push(op.id);
          continue;
        }

        await flushPendingDeletes(pendingDeleteIds);

        if (op.action === 'updatePermission') {
          await executor
            .updateTable(ResourcePermissionTableName)
            .set({ permission: op.permission })
            .where('_id', '=', op.id)
            .where('team_id', '=', normalizedTeamId)
            .execute();
          continue;
        }

        if (op.action === 'reassignTmb') {
          await this.withUniqueConflict(
            () =>
              executor
                .updateTable(ResourcePermissionTableName)
                .set({
                  collaborator_type: 'tmb',
                  collaborator_id: op.tmbId,
                  ...(op.permission !== undefined ? { permission: op.permission } : {})
                })
                .where('_id', '=', op.id)
                .where('team_id', '=', normalizedTeamId)
                .execute(),
            { table: ResourcePermissionTableName, constraint: UNIQUE_RES_CLB_INDEX_NAME }
          );
          continue;
        }

        await this.withUniqueConflict(
          () =>
            executor
              .updateTable(ResourcePermissionTableName)
              .set({
                collaborator_type: 'org',
                collaborator_id: op.orgId
              })
              .where('_id', '=', op.id)
              .where('team_id', '=', normalizedTeamId)
              .execute(),
          { table: ResourcePermissionTableName, constraint: UNIQUE_RES_CLB_INDEX_NAME }
        );
      }

      await flushPendingDeletes(pendingDeleteIds);
    });
  }

  async deleteByResource({
    teamId,
    resourceType,
    resourceId,
    tx
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceId?: string;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedResourceId = this.normalizeOptionalResourceIdFilter(resourceId);
    if (normalizedTeamId === null || normalizedResourceId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(ResourcePermissionTableName)
      .where('team_id', '=', normalizedTeamId)
      .where('resource_type', '=', resourceType)
      .where('resource_id', '=', normalizedResourceId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }

  async deleteByResources({
    teamId,
    resourceType,
    resourceIds,
    limit,
    tx
  }: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceIds: readonly string[];
    limit?: number;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validResourceIds = toUniqueEntityIds(resourceIds);
    if (normalizedTeamId === null || validResourceIds.length === 0) {
      return 0;
    }

    if (limit !== undefined) {
      if (validResourceIds.length > RESOURCE_PERMISSION_CHUNK_SIZE) {
        throw new RangeError('Too many resources for one deletion page');
      }
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_OCEANBASE_DELETE_BATCH_LIMIT) {
        throw new RangeError('Invalid deletion page size');
      }
      const encodedChunk = validResourceIds.map(encodeBinaryKey);
      const res = await executor
        .deleteFrom(ResourcePermissionTableName)
        .where('team_id', '=', normalizedTeamId)
        .where('resource_type', '=', resourceType)
        .where(
          'resource_id',
          encodedChunk.length === 1 ? '=' : 'in',
          encodedChunk.length === 1 ? encodedChunk[0]! : encodedChunk
        )
        .limit(limit)
        .executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n);
    }

    let deleted = 0;
    for (const chunk of this.chunkBatch(validResourceIds, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      const encodedChunk = chunk.map(encodeBinaryKey);
      const res = await executor
        .deleteFrom(ResourcePermissionTableName)
        .where('team_id', '=', normalizedTeamId)
        .where('resource_type', '=', resourceType)
        .where(
          'resource_id',
          encodedChunk.length === 1 ? '=' : 'in',
          encodedChunk.length === 1 ? encodedChunk[0]! : encodedChunk
        )
        .executeTakeFirst();
      deleted += Number(res.numDeletedRows ?? 0n);
    }

    return deleted;
  }

  async deleteByResourceIdsForTeams({
    teamIds,
    resourceType,
    resourceIds,
    tx
  }: {
    teamIds: readonly string[];
    resourceType: PerResourceTypeEnum;
    resourceIds: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validTeamIds = toUniqueEntityIds(teamIds);
    const validResourceIds = toUniqueEntityIds(resourceIds);
    if (validTeamIds.length === 0 || validResourceIds.length === 0) {
      return 0;
    }

    const fixedParams = 1; // resource_type
    const teamChunkSize = Math.max(
      1,
      Math.min(
        RESOURCE_PERMISSION_CHUNK_SIZE,
        Math.floor((DEFAULT_OCEANBASE_MAX_BIND_PARAMS - fixedParams) / 2)
      )
    );
    let deleted = 0;
    for (const teamChunk of this.chunkBatch(validTeamIds, teamChunkSize)) {
      const resChunkSize = Math.max(
        1,
        Math.min(
          RESOURCE_PERMISSION_CHUNK_SIZE,
          DEFAULT_OCEANBASE_MAX_BIND_PARAMS - fixedParams - teamChunk.length
        )
      );
      for (const resChunk of this.chunkBatch(validResourceIds, resChunkSize)) {
        const encodedResChunk = resChunk.map(encodeBinaryKey);
        const res = await executor
          .deleteFrom(ResourcePermissionTableName)
          .where('resource_type', '=', resourceType)
          .where(
            'team_id',
            teamChunk.length === 1 ? '=' : 'in',
            teamChunk.length === 1 ? teamChunk[0]! : teamChunk
          )
          .where(
            'resource_id',
            encodedResChunk.length === 1 ? '=' : 'in',
            encodedResChunk.length === 1 ? encodedResChunk[0]! : encodedResChunk
          )
          .executeTakeFirst();
        deleted += Number(res.numDeletedRows ?? 0n);
      }
    }

    return deleted;
  }

  async deleteByResourceIdsAcrossTeams({
    resourceType,
    resourceIds,
    tx
  }: {
    resourceType: PerResourceTypeEnum;
    resourceIds: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validResourceIds = toUniqueEntityIds(resourceIds);
    if (validResourceIds.length === 0) {
      return 0;
    }

    let deleted = 0;
    for (const chunk of this.chunkBatch(validResourceIds, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      const encodedChunk = chunk.map(encodeBinaryKey);
      const res = await executor
        .deleteFrom(ResourcePermissionTableName)
        .where('resource_type', '=', resourceType)
        .where(
          'resource_id',
          encodedChunk.length === 1 ? '=' : 'in',
          encodedChunk.length === 1 ? encodedChunk[0]! : encodedChunk
        )
        .executeTakeFirst();
      deleted += Number(res.numDeletedRows ?? 0n);
    }

    return deleted;
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(ResourcePermissionTableName)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }

  async deleteCollaborator({
    teamId,
    collaborator,
    resourceType,
    excludeResourceType,
    resourceIds,
    tx
  }: {
    teamId?: string;
    collaborator: ResourcePermissionCollaboratorIdInput;
    resourceType?: PerResourceTypeEnum | readonly PerResourceTypeEnum[];
    excludeResourceType?: PerResourceTypeEnum | readonly PerResourceTypeEnum[];
    resourceIds?: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const parsedCollaborator = this.parseCollaboratorFilter(collaborator);
    if (parsedCollaborator === null) {
      return 0;
    }

    let normalizedTeamId: string | undefined;
    if (teamId !== undefined) {
      const parsedTeamId = this.tryNormalizeId(teamId);
      if (parsedTeamId === null) {
        return 0;
      }
      normalizedTeamId = parsedTeamId;
    }

    const scopeFilter = resolveResourceTypeScopeFilter({ resourceType, excludeResourceType });
    if (scopeFilter.mode === 'include' && scopeFilter.types.length === 0) {
      return 0;
    }

    const executeScopedDelete = (resChunk?: readonly string[]) =>
      executor
        .deleteFrom(ResourcePermissionTableName)
        .where('collaborator_type', '=', parsedCollaborator.type)
        .where('collaborator_id', '=', parsedCollaborator.id)
        .$if(normalizedTeamId !== undefined, (qb) => qb.where('team_id', '=', normalizedTeamId!))
        .$if(scopeFilter.mode === 'include', (qb) => {
          const types = scopeFilter.mode === 'include' ? scopeFilter.types : [];
          return qb.where(
            'resource_type',
            types.length === 1 ? '=' : 'in',
            types.length === 1 ? types[0]! : types
          );
        })
        .$if(scopeFilter.mode === 'exclude', (qb) => {
          const types = scopeFilter.mode === 'exclude' ? scopeFilter.types : [];
          return qb.where(
            'resource_type',
            types.length === 1 ? '!=' : 'not in',
            types.length === 1 ? types[0]! : types
          );
        })
        .$if(resChunk !== undefined, (qb) => {
          const encodedResChunk = resChunk!.map(encodeBinaryKey);
          return qb.where(
            'resource_id',
            encodedResChunk.length === 1 ? '=' : 'in',
            encodedResChunk.length === 1 ? encodedResChunk[0]! : encodedResChunk
          );
        })
        .executeTakeFirst();

    if (resourceIds !== undefined) {
      const validResourceIds = toUniqueEntityIds(resourceIds);
      if (validResourceIds.length === 0) {
        return 0;
      }

      let deleted = 0;
      for (const chunk of this.chunkBatch(validResourceIds, RESOURCE_PERMISSION_CHUNK_SIZE)) {
        const res = await executeScopedDelete(chunk);
        deleted += Number(res.numDeletedRows ?? 0n);
      }
      return deleted;
    }

    const res = await executeScopedDelete();
    return Number(res.numDeletedRows ?? 0n);
  }
}
