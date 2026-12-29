import type { AnyBulkWriteOperation, FilterQuery, Types } from 'mongoose';
import z from 'zod';
import {
  createEntityId,
  EntityIdSchema,
  EntityIdStringSchema,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbTransactionOutcomeUnknownError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import {
  collectMongoErrorChain,
  getMongoBulkWriteErrors,
  getMongoWriteErrorCode,
  hasNodeMongooseValidationError,
  hasNodeWriteConcernError,
  isPureMongoDuplicateKeyBulkError
} from '../../../mongo/errors';
import {
  applyKeysetCursor,
  buildEqOrInFilter,
  MAX_MONGO_INSERT_CHUNK_SIZE,
  normalizeMongoNumericFields,
  type MongoBulkUpsertOperation
} from '../../../mongo/query';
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
import { resourcePermissionMongoCollection, type ResourcePermissionMongoDoc } from './schema';

const RESOURCE_PERMISSION_CHUNK_SIZE = MAX_MONGO_INSERT_CHUNK_SIZE;
const DEFAULT_COLLABORATOR_PAGE_LIMIT = 500;
const MAX_COLLABORATOR_PAGE_LIMIT = 5000;

const RESOURCE_PERMISSION_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  groupId: 1,
  orgId: 1,
  resourceType: 1,
  permission: 1,
  resourceId: 1,
  resourceName: 1
} as const;

const RESOURCE_PERMISSION_MEMBER_ROW_PROJECTION = {
  _id: 1,
  resourceId: 1,
  permission: 1,
  tmbId: 1,
  groupId: 1,
  orgId: 1
} as const;

const RESOURCE_PERMISSION_VALUE_PROJECTION = {
  _id: 1,
  permission: 1
} as const;

const RESOURCE_PERMISSION_PAGE_PROJECTION = {
  _id: 1,
  resourceId: 1
} as const;

const CollaboratorResourceCursorSchema = z
  .object({ _id: EntityIdSchema })
  .transform((row) => row._id);

type CollaboratorField = 'tmbId' | 'groupId' | 'orgId';

type ResolvedCollaborator = {
  field: CollaboratorField;
  id: string;
};

const assertValidPermissionMask = (permissionMask: number): void => {
  if (!Number.isSafeInteger(permissionMask) || permissionMask <= 0) {
    throw new RangeError('Permission mask must be a positive safe integer');
  }
};

const resolveCollaboratorField = (
  collaborator: ResourcePermissionCollaboratorIdOutput
): ResolvedCollaborator => {
  if (collaborator.tmbId !== undefined) {
    return { field: 'tmbId', id: collaborator.tmbId };
  }
  if (collaborator.groupId !== undefined) {
    return { field: 'groupId', id: collaborator.groupId };
  }
  return { field: 'orgId', id: collaborator.orgId };
};

const normalizePermissionDoc = (doc: unknown): unknown =>
  normalizeMongoNumericFields(doc, ['permission']);

/** 仅当异常纯由 MongoDB `WriteConflict`（112）引起且不含写关注错误、预校验错误或其他错误码时返回 `true`。 */
const isPureMongoWriteConflictError = (error: unknown): boolean => {
  const chain = collectMongoErrorChain(error);
  if (chain.length === 0) {
    return false;
  }

  let hasWriteConflict = false;
  for (const node of chain) {
    if (hasNodeWriteConcernError(node) || hasNodeMongooseValidationError(node)) {
      return false;
    }
    if ('code' in node && node.code !== undefined && node.code !== 112) {
      return false;
    }
    const writeErrors = getMongoBulkWriteErrors(node);
    if (writeErrors !== undefined) {
      if (!writeErrors.every((entry) => getMongoWriteErrorCode(entry) === 112)) {
        return false;
      }
      hasWriteConflict = true;
    }
    if (
      ('code' in node && node.code === 112) ||
      ('codeName' in node && node.codeName === 'WriteConflict')
    ) {
      hasWriteConflict = true;
    }
  }

  return hasWriteConflict;
};

/** `resource_permissions` 领域仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoResourcePermissionRepository
  extends MongoRepositoryBase<ResourcePermissionMongoDoc, typeof ResourcePermissionReadSchema>
  implements ResourcePermissionRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: resourcePermissionMongoCollection,
      readSchema: ResourcePermissionReadSchema,
      runtime
    });
  }

  private buildResourceIdFilter(resourceId?: string): { resourceId: Types.ObjectId | null } | null {
    // 历史团队 ACL 既可能存储 null，也可能没有 resourceId 字段；{ resourceId: null } 同时匹配两态。
    if (resourceId === undefined || resourceId === '') {
      return { resourceId: null };
    }
    const resourceOid = this.tryOid(resourceId);
    if (resourceOid === null) {
      return null;
    }
    return { resourceId: resourceOid };
  }

  private buildSingleCollaboratorFilter(
    collaborator: ResourcePermissionCollaboratorIdInput
  ): FilterQuery<ResourcePermissionMongoDoc> | null {
    const parsed = ResourcePermissionCollaboratorIdWriteSchema.safeParse(collaborator);
    if (!parsed.success) {
      return null;
    }
    const resolved = resolveCollaboratorField(parsed.data);
    return { [resolved.field]: this.oid(resolved.id) };
  }

  private buildCollaboratorOrFilters(
    collaborators: readonly ResourcePermissionCollaboratorIdInput[]
  ): FilterQuery<ResourcePermissionMongoDoc>[] {
    const tmbIds: string[] = [];
    const groupIds: string[] = [];
    const orgIds: string[] = [];

    for (const item of collaborators) {
      const parsed = ResourcePermissionCollaboratorIdWriteSchema.safeParse(item);
      if (!parsed.success) {
        continue;
      }
      const resolved = resolveCollaboratorField(parsed.data);
      if (resolved.field === 'tmbId') {
        tmbIds.push(resolved.id);
      } else if (resolved.field === 'groupId') {
        groupIds.push(resolved.id);
      } else {
        orgIds.push(resolved.id);
      }
    }

    return this.buildMemberIdentityOrFilters({ tmbIds, groupIds, orgIds });
  }

  private buildMemberIdentityOrFilters({
    tmbIds = [],
    groupIds = [],
    orgIds = []
  }: {
    tmbIds?: readonly string[];
    groupIds?: readonly string[];
    orgIds?: readonly string[];
  }): FilterQuery<ResourcePermissionMongoDoc>[] {
    const filters: FilterQuery<ResourcePermissionMongoDoc>[] = [];
    const tmbOids = this.validUniqueOids(tmbIds);
    const groupOids = this.validUniqueOids(groupIds);
    const orgOids = this.validUniqueOids(orgIds);

    if (tmbOids.length > 0) {
      filters.push({ tmbId: buildEqOrInFilter(tmbOids) });
    }
    if (groupOids.length > 0) {
      filters.push({ groupId: buildEqOrInFilter(groupOids) });
    }
    if (orgOids.length > 0) {
      filters.push({ orgId: buildEqOrInFilter(orgOids) });
    }
    return filters;
  }

  private attachCollaboratorFilters(
    baseFilter: FilterQuery<ResourcePermissionMongoDoc>,
    collaboratorFilters: readonly FilterQuery<ResourcePermissionMongoDoc>[]
  ): FilterQuery<ResourcePermissionMongoDoc> {
    if (collaboratorFilters.length === 1) {
      return {
        ...baseFilter,
        ...collaboratorFilters[0]
      };
    }
    return {
      ...baseFilter,
      $or: [...collaboratorFilters]
    };
  }

  private buildInsertDoc({
    teamOid,
    resourceType,
    resourceOid,
    collaborator,
    permission
  }: {
    teamOid: Types.ObjectId;
    resourceType: PerResourceTypeEnum;
    resourceOid?: Types.ObjectId;
    collaborator: ResolvedCollaborator;
    permission: number;
  }): {
    _id: Types.ObjectId;
    teamId: Types.ObjectId;
    resourceType: PerResourceTypeEnum;
    permission: number;
    resourceId?: Types.ObjectId;
    tmbId?: Types.ObjectId;
    groupId?: Types.ObjectId;
    orgId?: Types.ObjectId;
  } {
    return {
      _id: this.oid(createEntityId()),
      teamId: teamOid,
      resourceType,
      permission,
      ...(resourceOid !== undefined ? { resourceId: resourceOid } : {}),
      [collaborator.field]: this.oid(collaborator.id)
    };
  }

  private buildSnapshotDocs({
    teamOid,
    resourceType,
    resources
  }: {
    teamOid: Types.ObjectId;
    resourceType: PerResourceTypeEnum;
    resources: readonly ResourcePermissionSnapshotWriteInput[];
  }): {
    resourceOids: Types.ObjectId[];
    docs: Array<ReturnType<MongoResourcePermissionRepository['buildInsertDoc']>>;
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
          collaborator: resolveCollaboratorField(collaborator),
          permission: collaborator.permission
        }))
      );
    }

    const resourceOids: Types.ObjectId[] = [];
    const docs: Array<ReturnType<MongoResourcePermissionRepository['buildInsertDoc']>> = [];
    for (const [resourceId, collaborators] of snapshotMap.entries()) {
      const resourceOid = this.oid(resourceId);
      resourceOids.push(resourceOid);
      for (const item of collaborators) {
        docs.push(
          this.buildInsertDoc({
            teamOid,
            resourceType,
            resourceOid,
            collaborator: item.collaborator,
            permission: item.permission
          })
        );
      }
    }

    return { resourceOids, docs };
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const resFilter = this.buildResourceIdFilter(resourceId);
    if (teamOid === null || resFilter === null) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          resourceType,
          ...resFilter
        },
        RESOURCE_PERMISSION_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs.map(normalizePermissionDoc));
  }

  async listResourcePage({
    teamId,
    resourceType,
    resourceId,
    afterId,
    limit,
    tx,
    useReadReplica
  }: Parameters<ResourcePermissionRepository['listResourcePage']>[0]) {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const team = this.tryOid(teamId);
    const resource = this.tryOid(resourceId);
    if (!team || !resource) return { items: [] };
    return this.findKeysetPage({
      filter: applyKeysetCursor({
        filter: { teamId: team, resourceType, resourceId: resource },
        ...(afterId !== undefined ? { cursor: { id: afterId } } : {})
      }),
      projection: RESOURCE_PERMISSION_PROJECTION,
      sort: { _id: 1 },
      limit,
      defaultLimit: DEFAULT_COLLABORATOR_PAGE_LIMIT,
      maxLimit: MAX_COLLABORATOR_PAGE_LIMIT,
      cursorSchema: CollaboratorResourceCursorSchema,
      transformRaw: normalizePermissionDoc,
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const resourceOids = this.validUniqueOids(resourceIds);
    if (teamOid === null || resourceOids.length === 0) {
      return [];
    }

    const parsedRows: ResourcePermissionDTO[] = [];
    for (const chunk of this.chunkBatch(resourceOids, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      const docs = await this.model
        .find(
          {
            teamId: teamOid,
            resourceType,
            resourceId: buildEqOrInFilter(chunk)
          },
          RESOURCE_PERMISSION_PROJECTION,
          readOpts
        )
        .lean();
      for (const row of this.parseList(docs.map(normalizePermissionDoc))) {
        parsedRows.push(row);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const resourceOids = this.validUniqueOids(resourceIds);
    const collaboratorFilters = this.buildCollaboratorOrFilters(collaborators);
    if (teamOid === null || resourceOids.length === 0 || collaboratorFilters.length === 0) {
      return [];
    }

    const parsedRows: ResourcePermissionMemberRowDTO[] = [];
    for (const chunk of this.chunkBatch(resourceOids, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      const filter = this.attachCollaboratorFilters(
        {
          teamId: teamOid,
          resourceType,
          resourceId: buildEqOrInFilter(chunk)
        },
        collaboratorFilters
      );
      const docs = await this.model
        .find(filter, RESOURCE_PERMISSION_MEMBER_ROW_PROJECTION, readOpts)
        .lean();
      for (const row of this.parseList(
        docs.map(normalizePermissionDoc),
        ResourcePermissionMemberRowReadSchema
      )) {
        parsedRows.push(row);
      }
    }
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    assertValidPermissionMask(permissionMask);
    const teamOid = this.tryOid(teamId);
    const resourceOids = this.validUniqueOids(resourceIds);
    const collaboratorFilters = this.buildMemberIdentityOrFilters({
      tmbIds: tmbId === undefined ? [] : [tmbId],
      groupIds,
      orgIds
    });
    if (teamOid === null || resourceOids.length === 0 || collaboratorFilters.length === 0) {
      return [];
    }

    const parsedRows: ResourcePermissionMemberRowDTO[] = [];
    for (const chunk of this.chunkBatch(resourceOids, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      const filter = this.attachCollaboratorFilters(
        {
          resourceType,
          teamId: teamOid,
          resourceId: buildEqOrInFilter(chunk),
          permission: { $bitsAnySet: permissionMask }
        },
        collaboratorFilters
      );
      const docs = await this.model
        .find(filter, RESOURCE_PERMISSION_MEMBER_ROW_PROJECTION, readOpts)
        .lean();
      for (const row of this.parseList(
        docs.map(normalizePermissionDoc),
        ResourcePermissionMemberRowReadSchema
      )) {
        parsedRows.push(row);
      }
    }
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    assertValidPermissionMask(permissionMask);
    const teamOid = this.tryOid(teamId);
    const resourceOids = this.validUniqueOids(resourceIds);
    const collaboratorFilters = this.buildMemberIdentityOrFilters({
      tmbIds: tmbId === undefined ? [] : [tmbId],
      groupIds,
      orgIds
    });
    if (teamOid === null || resourceOids.length === 0 || collaboratorFilters.length === 0) {
      return [];
    }

    const matchedIds = new Set<string>();
    for (const chunk of this.chunkBatch(resourceOids, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      const filter = this.attachCollaboratorFilters(
        {
          resourceType,
          teamId: teamOid,
          resourceId: buildEqOrInFilter(chunk),
          permission: { $bitsAnySet: permissionMask }
        },
        collaboratorFilters
      );
      const distinctValues = await this.model.distinct('resourceId', filter).setOptions(readOpts);
      for (const value of distinctValues) {
        if (value !== null && value !== undefined) {
          matchedIds.add(normalizeEntityId(String(value)));
        }
      }
    }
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (roleMask !== undefined) {
      assertValidPermissionMask(roleMask);
    }

    const teamOid = this.tryOid(teamId);
    const collaboratorFilters = this.buildMemberIdentityOrFilters({
      tmbIds: tmbId !== undefined ? [tmbId] : [],
      groupIds: groupIds ?? [],
      orgIds: orgIds ?? []
    });
    if (teamOid === null || collaboratorFilters.length === 0) {
      return [];
    }

    const permissionFilter: FilterQuery<ResourcePermissionMongoDoc> =
      roleMask === undefined
        ? {}
        : {
            permission:
              bitMatchMode === 'all' ? { $bitsAllSet: roleMask } : { $bitsAnySet: roleMask }
          };

    const filter = this.attachCollaboratorFilters(
      {
        teamId: teamOid,
        resourceType,
        resourceId: { $exists: true },
        ...permissionFilter
      },
      collaboratorFilters
    );

    const distinctValues = await this.model.distinct('resourceId', filter).setOptions(readOpts);
    const matchedIds = new Set<string>();
    for (const value of distinctValues) {
      if (value !== null && value !== undefined) {
        matchedIds.add(normalizeEntityId(String(value)));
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          resourceType,
          $or: [{ resourceId: { $exists: true } }, { resourceName: { $exists: true } }]
        },
        RESOURCE_PERMISSION_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs.map(normalizePermissionDoc));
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const resFilter = this.buildResourceIdFilter(resourceId);
    const collaboratorFilter = this.buildSingleCollaboratorFilter(collaborator);
    if (teamOid === null || resFilter === null || collaboratorFilter === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          teamId: teamOid,
          resourceType,
          ...resFilter,
          ...collaboratorFilter
        },
        RESOURCE_PERMISSION_VALUE_PROJECTION,
        readOpts
      )
      .lean();
    if (doc === null) {
      return null;
    }
    return this.parseRow(normalizePermissionDoc(doc), ResourcePermissionValueOnlyReadSchema)
      .permission;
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const resFilter = this.buildResourceIdFilter(resourceId);
    const collaboratorFilters = this.buildCollaboratorOrFilters(collaborators);
    if (teamOid === null || resFilter === null || collaboratorFilters.length === 0) {
      return [];
    }

    const filter = this.attachCollaboratorFilters(
      {
        teamId: teamOid,
        resourceType,
        ...resFilter
      },
      collaboratorFilters
    );
    const docs = await this.model.find(filter, RESOURCE_PERMISSION_PROJECTION, readOpts).lean();
    return this.parseList(docs.map(normalizePermissionDoc));
  }

  async findCollaboratorResourcePage({
    teamId,
    collaborator,
    resourceType,
    afterId,
    limit,
    onRowError,
    tx,
    useReadReplica
  }: {
    teamId: string;
    collaborator: ResourcePermissionCollaboratorIdInput;
    resourceType: PerResourceTypeEnum;
    afterId?: string;
    limit: number;
    onRowError?: 'strict' | 'skip';
  } & DbReadOptions): Promise<{
    items: ResourcePermissionCollaboratorResourceItemDTO[];
    nextCursor?: string;
  }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const collaboratorFilter = this.buildSingleCollaboratorFilter(collaborator);
    if (teamOid === null || collaboratorFilter === null) {
      return { items: [] };
    }

    const baseFilter: FilterQuery<ResourcePermissionMongoDoc> = {
      teamId: teamOid,
      resourceType,
      ...collaboratorFilter,
      resourceId: { $exists: true, $ne: null }
    };
    const filter = applyKeysetCursor({
      filter: baseFilter,
      ...(afterId !== undefined ? { cursor: { id: afterId } } : {})
    });

    return this.findKeysetPage({
      onRowError,
      filter,
      projection: RESOURCE_PERMISSION_PAGE_PROJECTION,
      sort: { _id: 1 },
      limit,
      defaultLimit: DEFAULT_COLLABORATOR_PAGE_LIMIT,
      maxLimit: MAX_COLLABORATOR_PAGE_LIMIT,
      cursorSchema: CollaboratorResourceCursorSchema,
      transformRaw: (rawDoc) => ({
        id: '_id' in rawDoc ? rawDoc._id : undefined,
        resourceId: 'resourceId' in rawDoc ? rawDoc.resourceId : undefined
      }),
      readSchema: ResourcePermissionCollaboratorResourceItemReadSchema,
      readOpts
    });
  }

  async existsCollectionCollaboratorAcl({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: { teamId: string; tmbId: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne(
        {
          teamId: teamOid,
          resourceType: PerResourceTypeEnum.collection,
          tmbId: tmbOid,
          resourceId: { $exists: true, $ne: null }
        },
        { _id: 1 },
        readOpts
      )
      .lean();
    return doc !== null;
  }

  async listByTeamAndTmbs({
    teamId,
    tmbIds,
    resourceTypes,
    resourceIds,
    onRowError,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbIds: readonly string[];
    resourceTypes?: readonly PerResourceTypeEnum[];
    resourceIds?: readonly string[];
    onRowError?: 'strict' | 'skip';
  } & DbReadOptions): Promise<ResourcePermissionDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const tmbOids = this.validUniqueOids(tmbIds);
    if (teamOid === null || tmbOids.length === 0) {
      return [];
    }

    const uniqueResourceTypes =
      resourceTypes !== undefined ? Array.from(new Set(resourceTypes)) : undefined;
    if (uniqueResourceTypes !== undefined && uniqueResourceTypes.length === 0) {
      return [];
    }

    const baseFilter: FilterQuery<ResourcePermissionMongoDoc> = {
      teamId: teamOid,
      tmbId: buildEqOrInFilter(tmbOids),
      ...(uniqueResourceTypes !== undefined
        ? { resourceType: buildEqOrInFilter(uniqueResourceTypes) }
        : {})
    };

    const parsePermissions = (docs: readonly unknown[]) =>
      onRowError === 'strict'
        ? docs.map((doc) => this.parseRow(normalizePermissionDoc(doc)))
        : this.parseList(docs.map(normalizePermissionDoc));

    if (resourceIds === undefined) {
      const docs = await this.model
        .find(baseFilter, RESOURCE_PERMISSION_PROJECTION, readOpts)
        .lean();
      return parsePermissions(docs);
    }

    const resourceOids = this.validUniqueOids(resourceIds);
    if (resourceOids.length === 0) {
      return [];
    }

    const parsedRows: ResourcePermissionDTO[] = [];
    for (const chunk of this.chunkBatch(resourceOids, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      const docs = await this.model
        .find(
          {
            ...baseFilter,
            resourceId: buildEqOrInFilter(chunk)
          },
          RESOURCE_PERMISSION_PROJECTION,
          readOpts
        )
        .lean();
      for (const row of parsePermissions(docs)) {
        parsedRows.push(row);
      }
    }
    return parsedRows;
  }

  async listOrgRowsByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<ResourcePermissionDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          orgId: { $exists: true, $ne: null }
        },
        RESOURCE_PERMISSION_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs.map(normalizePermissionDoc));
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    const parsedType = ResourcePermissionTypeSchema.parse(resourceType);
    const parsedPermission = ResourcePermissionValueWriteSchema.parse(permission);
    const resolvedCollaborator = resolveCollaboratorField(
      ResourcePermissionCollaboratorIdWriteSchema.parse(collaborator)
    );
    const collaboratorOid = this.oid(resolvedCollaborator.id);

    // MongoDB 部分唯一索引 `{ resourceId: { $exists: true }, <field>: { $exists: true } }`
    // 同时覆盖 `resourceId: null`（团队级 upsert 首次插入会写入 `resourceId: null`），统一走
    // `bulkUpsertChunked` 兼容历史缺失/null 两态，并收敛并发 E11000（非事务重试、事务内转可重试冲突）。
    const resourceOid =
      resourceId !== undefined && resourceId !== ''
        ? this.oid(EntityIdStringSchema.parse(resourceId))
        : null;

    await this.bulkUpsertChunked({
      operations: [
        {
          filter: {
            teamId: teamOid,
            resourceType: parsedType,
            resourceId: resourceOid,
            [resolvedCollaborator.field]: collaboratorOid
          },
          update: {
            $set: { permission: parsedPermission }
          }
        }
      ],
      uniqueKeyFields: ['resourceType', 'teamId', 'resourceId', resolvedCollaborator.field],
      txOpts
    });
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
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
      const collaborator = resolveCollaboratorField(parsed.collaborator);
      dedupedByKey.set(`${parsed.resourceId}:${collaborator.field}:${collaborator.id}`, {
        resourceId: parsed.resourceId,
        collaborator,
        permission: parsed.permission
      });
    }

    // 按协作者主体列分组调用 bulkUpsertChunked，精确匹配各自的部分唯一索引字段集。
    const operationsByField: Record<
      CollaboratorField,
      MongoBulkUpsertOperation<ResourcePermissionMongoDoc>[]
    > = {
      tmbId: [],
      groupId: [],
      orgId: []
    };

    for (const item of dedupedByKey.values()) {
      operationsByField[item.collaborator.field].push({
        filter: {
          resourceType: parsedType,
          teamId: teamOid,
          resourceId: this.oid(item.resourceId),
          [item.collaborator.field]: this.oid(item.collaborator.id)
        },
        update: {
          $set: { permission: item.permission }
        }
      });
    }

    for (const field of ['tmbId', 'groupId', 'orgId'] as const) {
      const operations = operationsByField[field];
      if (operations.length === 0) {
        continue;
      }
      await this.bulkUpsertChunked({
        operations,
        uniqueKeyFields: ['resourceType', 'teamId', 'resourceId', field],
        chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
        txOpts
      });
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    const parsedType = ResourcePermissionTypeSchema.parse(resourceType);
    if (resources.length === 0) {
      return 0;
    }

    const { docs } = this.buildSnapshotDocs({
      teamOid,
      resourceType: parsedType,
      resources
    });
    if (docs.length === 0) {
      return 0;
    }

    return this.insertChunkedCount({
      docs,
      chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
      txOpts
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
    const txOpts = this.txOpts(tx);
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        'ResourcePermissionRepository.replaceResource requires an active transaction'
      );
    }

    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    const parsedType = ResourcePermissionTypeSchema.parse(resourceType);
    const resourceOid = this.oid(EntityIdStringSchema.parse(resourceId));
    const docs = collaborators.map((collaborator) => {
      const parsed = ResourcePermissionCollaboratorWriteSchema.parse(collaborator);
      return this.buildInsertDoc({
        teamOid,
        resourceType: parsedType,
        resourceOid,
        collaborator: resolveCollaboratorField(parsed),
        permission: parsed.permission
      });
    });

    await this.deleteManyCount(
      {
        teamId: teamOid,
        resourceType: parsedType,
        resourceId: resourceOid
      },
      txOpts
    );

    if (docs.length === 0) {
      return;
    }

    await this.insertChunkedCount({
      docs,
      chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
      txOpts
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
    const txOpts = this.txOpts(tx);
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        'ResourcePermissionRepository.replaceResources requires an active transaction'
      );
    }

    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    const parsedType = ResourcePermissionTypeSchema.parse(resourceType);
    if (resources.length === 0) {
      return;
    }

    const { resourceOids, docs } = this.buildSnapshotDocs({
      teamOid,
      resourceType: parsedType,
      resources
    });

    await this.deleteManyByInChunks({
      values: resourceOids,
      chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
      txOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        resourceType: parsedType,
        resourceId: idFilter
      })
    });

    if (docs.length === 0) {
      return;
    }

    await this.insertChunkedCount({
      docs,
      chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
      txOpts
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
    const txOpts = this.txOpts(tx);
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        'ResourcePermissionRepository.replaceTeam requires an active transaction'
      );
    }

    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    const parsedCollaborators = collaborators.map((collaborator) =>
      ResourcePermissionCollaboratorWriteSchema.parse(collaborator)
    );
    // 在删除旧团队快照前按归一化主体判重，与 OceanBase fg_rp_uniq_res_clb 保持一致。
    assertUniqueTeamCollaboratorTargets(parsedCollaborators);
    const docs = parsedCollaborators.map((parsed) =>
      this.buildInsertDoc({
        teamOid,
        resourceType: PerResourceTypeEnum.team,
        collaborator: resolveCollaboratorField(parsed),
        permission: parsed.permission
      })
    );

    await this.deleteManyCount(
      {
        teamId: teamOid,
        resourceType: PerResourceTypeEnum.team,
        resourceId: null
      },
      txOpts
    );

    if (docs.length === 0) {
      return;
    }

    await this.insertChunkedCount({
      docs,
      chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
      txOpts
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
    const txOpts = this.txOpts(tx);
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        'ResourcePermissionRepository.patchResources requires an active transaction'
      );
    }

    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    const parsedType = ResourcePermissionTypeSchema.parse(resourceType);
    if (patches.length === 0) {
      return;
    }

    const patchesByKey = new Map<
      string,
      {
        resourceOid: Types.ObjectId;
        collaborator: ResolvedCollaborator;
        action: 'insert' | 'update' | 'delete';
        permission?: number;
      }
    >();
    for (const patch of patches) {
      const parsed = ResourcePermissionPatchWriteSchema.parse(patch);
      const collaborator = resolveCollaboratorField(parsed.collaborator);
      patchesByKey.set(`${parsed.resourceId}:${collaborator.field}:${collaborator.id}`, {
        resourceOid: this.oid(parsed.resourceId),
        collaborator,
        action: parsed.action,
        ...(parsed.action !== 'delete' ? { permission: parsed.permission } : {})
      });
    }

    const deleteOperations: AnyBulkWriteOperation<ResourcePermissionMongoDoc>[] = [];
    const updateOperations: AnyBulkWriteOperation<ResourcePermissionMongoDoc>[] = [];
    const insertDocuments: Array<ReturnType<MongoResourcePermissionRepository['buildInsertDoc']>> =
      [];

    for (const item of patchesByKey.values()) {
      const filter: FilterQuery<ResourcePermissionMongoDoc> = {
        teamId: teamOid,
        resourceType: parsedType,
        resourceId: item.resourceOid,
        [item.collaborator.field]: this.oid(item.collaborator.id)
      };

      if (item.action === 'delete') {
        deleteOperations.push({ deleteOne: { filter } });
        continue;
      }

      if (item.action === 'insert') {
        insertDocuments.push(
          this.buildInsertDoc({
            teamOid,
            resourceType: parsedType,
            resourceOid: item.resourceOid,
            collaborator: item.collaborator,
            permission: item.permission!
          })
        );
        continue;
      }

      updateOperations.push({
        updateOne: {
          filter,
          update: { $set: { permission: item.permission! } }
        }
      });
    }

    // 分片（<= 1000）有序执行 delete → update(校验 matchedCount) → insert(映射冲突为可重试事务冲突)。
    for (const chunk of this.chunkBatch(deleteOperations, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      await this.model.bulkWrite(chunk, { ...txOpts, ordered: true });
    }

    for (const chunk of this.chunkBatch(updateOperations, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      const result = await this.model.bulkWrite(chunk, { ...txOpts, ordered: true });
      if (result.matchedCount !== chunk.length) {
        throw new DbTransactionConflictError(
          new Error('Resource permission update matched fewer rows than expected')
        );
      }
    }

    try {
      for (const chunk of this.chunkBatch(insertDocuments, RESOURCE_PERMISSION_CHUNK_SIZE)) {
        await this.model.collection.insertMany(chunk, { ...txOpts, ordered: true });
      }
    } catch (error) {
      if (isDbTransactionOutcomeUnknownError(error)) {
        throw error;
      }
      if (
        (['tmbId', 'groupId', 'orgId'] as const).some((field) =>
          this.isPureBulkUniqueConflictOnFields({
            error,
            fields: ['resourceType', 'teamId', 'resourceId', field]
          })
        )
      ) {
        throw new DbTransactionConflictError(error, 'Resource permission patch insert conflict');
      }
      if (isPureMongoDuplicateKeyBulkError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      if (isPureMongoWriteConflictError(error)) {
        throw new DbTransactionConflictError(error, 'Resource permission patch write conflict');
      }
      throw error;
    }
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
    const txOpts = this.txOpts(tx);
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        'ResourcePermissionRepository.applyRowMutations requires an active transaction'
      );
    }

    const teamOid = this.oid(EntityIdStringSchema.parse(teamId));
    if (operations.length === 0) {
      return;
    }

    const bulkOperations: AnyBulkWriteOperation<ResourcePermissionMongoDoc>[] = operations.map(
      (operation) => {
        const parsed = ResourcePermissionRowMutationWriteSchema.parse(operation);
        const filter: FilterQuery<ResourcePermissionMongoDoc> = {
          _id: this.oid(parsed.id),
          teamId: teamOid
        };

        if (parsed.action === 'delete') {
          return { deleteOne: { filter } };
        }
        if (parsed.action === 'updatePermission') {
          return {
            updateOne: {
              filter,
              update: { $set: { permission: parsed.permission } }
            }
          };
        }
        if (parsed.action === 'reassignTmb') {
          return {
            updateOne: {
              filter,
              update: {
                $set: {
                  tmbId: this.oid(parsed.tmbId),
                  ...(parsed.permission !== undefined ? { permission: parsed.permission } : {})
                }
              }
            }
          };
        }
        return {
          updateOne: {
            filter,
            update: {
              $set: {
                orgId: this.oid(parsed.orgId)
              }
            }
          }
        };
      }
    );

    for (const chunk of this.chunkBatch(bulkOperations, RESOURCE_PERMISSION_CHUNK_SIZE)) {
      await this.withUniqueConflict(() =>
        this.model.bulkWrite(chunk, { ...txOpts, ordered: true })
      );
    }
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const resFilter = this.buildResourceIdFilter(resourceId);
    if (teamOid === null || resFilter === null) {
      return 0;
    }

    return this.deleteManyCount(
      {
        teamId: teamOid,
        resourceType,
        ...resFilter
      },
      txOpts
    );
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const resourceOids = this.validUniqueOids(resourceIds);
    if (teamOid === null || resourceOids.length === 0) {
      return 0;
    }

    if (limit !== undefined) {
      if (resourceOids.length > RESOURCE_PERMISSION_CHUNK_SIZE)
        throw new RangeError('Too many resources for one deletion page');
      return this.deleteManyPage({
        filter: { teamId: teamOid, resourceType, resourceId: { $in: resourceOids } },
        limit,
        txOpts
      });
    }
    return this.deleteManyByInChunks({
      values: resourceOids,
      chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
      txOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        resourceType,
        resourceId: idFilter
      })
    });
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
    const txOpts = this.txOpts(tx);
    const teamOids = this.validUniqueOids(teamIds);
    const resourceOids = this.validUniqueOids(resourceIds);
    if (teamOids.length === 0 || resourceOids.length === 0) {
      return 0;
    }

    const teamFilter = buildEqOrInFilter(teamOids);
    return this.deleteManyByInChunks({
      values: resourceOids,
      chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
      txOpts,
      buildFilter: (idFilter) => ({
        resourceType,
        teamId: teamFilter,
        resourceId: idFilter
      })
    });
  }

  async deleteByResourceIdsAcrossTeams({
    resourceType,
    resourceIds,
    tx
  }: {
    resourceType: PerResourceTypeEnum;
    resourceIds: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const resourceOids = this.validUniqueOids(resourceIds);
    if (resourceOids.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: resourceOids,
      chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
      txOpts,
      buildFilter: (idFilter) => ({
        resourceType,
        resourceId: idFilter
      })
    });
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid }, txOpts);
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
    const txOpts = this.txOpts(tx);
    const collaboratorFilter = this.buildSingleCollaboratorFilter(collaborator);
    if (collaboratorFilter === null) {
      return 0;
    }

    let teamOid: Types.ObjectId | undefined;
    if (teamId !== undefined) {
      const parsedTeamOid = this.tryOid(teamId);
      if (parsedTeamOid === null) {
        return 0;
      }
      teamOid = parsedTeamOid;
    }

    const scopeFilter = resolveResourceTypeScopeFilter({ resourceType, excludeResourceType });
    if (scopeFilter.mode === 'include' && scopeFilter.types.length === 0) {
      return 0;
    }

    const resourceTypeFilter: FilterQuery<ResourcePermissionMongoDoc> = (() => {
      if (scopeFilter.mode === 'include') {
        return { resourceType: buildEqOrInFilter(scopeFilter.types) };
      }
      if (scopeFilter.mode === 'exclude') {
        return {
          resourceType:
            scopeFilter.types.length === 1
              ? { $ne: scopeFilter.types[0] }
              : { $nin: scopeFilter.types }
        };
      }
      return {};
    })();

    const baseFilter: FilterQuery<ResourcePermissionMongoDoc> = {
      ...(teamOid !== undefined ? { teamId: teamOid } : {}),
      ...resourceTypeFilter,
      ...collaboratorFilter
    };

    if (resourceIds !== undefined) {
      const resourceOids = this.validUniqueOids(resourceIds);
      if (resourceOids.length === 0) {
        return 0;
      }
      return this.deleteManyByInChunks({
        values: resourceOids,
        chunkSize: RESOURCE_PERMISSION_CHUNK_SIZE,
        txOpts,
        buildFilter: (idFilter) => ({
          ...baseFilter,
          resourceId: idFilter
        })
      });
    }

    return this.deleteManyCount(baseFilter, txOpts);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const collaboratorFilter = this.buildSingleCollaboratorFilter(collaborator);
    if (collaboratorFilter === null) {
      return [];
    }

    const baseFilter: FilterQuery<ResourcePermissionMongoDoc> = {
      resourceType,
      ...collaboratorFilter
    };

    const collectTeamIds = async (filter: FilterQuery<ResourcePermissionMongoDoc>) => {
      // 使用聚合 $group 替代 distinct()，兼容 MongoDB 多文档事务并避免单结果集 16MB 限制。
      const rows = await this.model
        .aggregate<{
          _id: unknown;
        }>(
          [{ $match: filter }, { $project: { _id: 0, teamId: 1 } }, { $group: { _id: '$teamId' } }],
          readOpts
        )
        .exec();
      return toUniqueEntityIds(
        rows.map((row) => (row._id !== null && row._id !== undefined ? String(row._id) : undefined))
      );
    };

    if (resourceIds !== undefined) {
      const resourceOids = this.validUniqueOids(resourceIds);
      if (resourceOids.length === 0) {
        return [];
      }
      const matchedTeamIds = new Set<string>();
      for (const chunk of this.chunkBatch(resourceOids, RESOURCE_PERMISSION_CHUNK_SIZE)) {
        const chunkTeamIds = await collectTeamIds({
          ...baseFilter,
          resourceId: buildEqOrInFilter(chunk)
        });
        for (const id of chunkTeamIds) {
          matchedTeamIds.add(id);
        }
      }
      return Array.from(matchedTeamIds);
    }

    return collectTeamIds(baseFilter);
  }
}
