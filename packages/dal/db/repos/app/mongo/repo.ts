import {
  markedDeletionRoots,
  buildEqOrInFilter,
  MAX_MONGO_INSERT_CHUNK_SIZE
} from '../../../mongo/query';
import {
  mongo,
  type AnyBulkWriteOperation,
  type FilterQuery,
  type PipelineStage,
  type Types
} from 'mongoose';
import type z from 'zod';
import {
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { AppListSortEnum, AppTypeEnum, AppTypeList } from '@fastgpt/global/core/app/constants';
import { buildModelIssueUpdatePipeline, modelIssuesUpdate } from '../../../mongo/modelIssueUpdate';
import { MongoRepositoryBase } from '../../../mongo/base';
import { withLocalReplicaReadOpts, type MongoReadOpts } from '../../../mongo/session';
import { clampQueryLimit, clampQueryOffset, resolveEntityIdScope } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import { APP_LIST_SORT_MONGO_MAP } from '../../_shared/appListSort';
import {
  AppAdminSearchItemReadSchema,
  AppAuditSummaryReadSchema,
  AppBasicInfoReadSchema,
  AppDeleteNodeReadSchema,
  AppFavouriteSummaryReadSchema,
  AppFieldNames,
  AppFolderPathNodeReadSchema,
  AppFolderScopeNodeReadSchema,
  AppFolderStructureNodeReadSchema,
  AppIdReadSchema,
  AppLegacyMcpChildReadSchema,
  AppListItemReadSchema,
  AppMcpSummaryReadSchema,
  AppModelIssueCandidateReadSchema,
  AppModelIssueScanReadSchema,
  AppNameAndDeletedReadSchema,
  AppNameReadSchema,
  AppOwnerRefReadSchema,
  AppParentLinkReadSchema,
  AppPartialReadSchema,
  AppPublishedLockReadSchema,
  AppPublishedLookupSummaryReadSchema,
  AppPublishedMetaReadSchema,
  AppPublishedPointerReadSchema,
  AppReadSchema,
  AppReferenceSourceNodeReadSchema,
  AppScheduledTriggerDueReadSchema,
  AppTeamScopeReadSchema,
  AppTmbIdReadSchema,
  AppTransferItemReadSchema,
  AppTreeNodeReadSchema,
  AppTypeReadSchema,
  AppWorkflowToolSummaryReadSchema,
  CreateAppWriteSchema,
  MoveAppWriteSchema,
  PublishAppStateWriteSchema,
  UpdateAppMetadataWriteSchema,
  type AppAdminSearchItemDTO,
  type AppAuditSummaryDTO,
  type AppBasicInfoDTO,
  type AppCountFilter,
  type AppDTO,
  type AppFavouriteSummaryDTO,
  type AppField,
  type AppFolderPathNodeDTO,
  type AppFolderScopeNodeDTO,
  type AppFolderStructureNodeDTO,
  type AppLegacyMcpChildDTO,
  type AppListFilter,
  type AppListItemDTO,
  type AppMcpSummaryDTO,
  type AppModelIssueCandidateDTO,
  type AppModelIssueScanRow,
  type AppNameAndDeletedDTO,
  type AppOwnerRefDTO,
  type AppParentLinkDTO,
  type AppPartialDTO,
  type AppPublishedLockDTO,
  type AppPublishedLookupSummaryDTO,
  type AppPublishedMetaDTO,
  type AppPublishedPointerDTO,
  type AppRepository,
  type AppScheduledTriggerDueDTO,
  type AppSubtreeNodeView,
  type AppSubtreeNodeViewMap,
  type AppTeamScopeDTO,
  type AppTransferItemDTO,
  type AppTreeNodeDTO,
  type AppWorkflowToolSummaryDTO,
  type CreateAppWriteInput,
  type MoveAppWriteInput,
  type PublishAppStateWriteInput,
  type UpdateAppMetadataWriteInput
} from '../repo.type';
import { appMongoCollection, type AppMongoDoc } from './schema';

const MODEL_ISSUE_SCAN_PROJECTION = {
  _id: 1,
  teamId: 1,
  publishedVersionId: 1,
  updateTime: 1,
  modelIssues: 1
} as const;
const PUBLISHED_MODEL_APP_TYPES = [...AppTypeList, AppTypeEnum.workflowTool];

const ID_PROJECTION = { _id: 1 } as const;
const TEAM_SCOPE_PROJECTION = { _id: 1, teamId: 1 } as const;
const TYPE_PROJECTION = { _id: 1, type: 1 } as const;
const NAME_PROJECTION = { _id: 1, name: 1 } as const;
const TMB_ID_PROJECTION = { _id: 1, tmbId: 1 } as const;
const PUBLISHED_POINTER_PROJECTION = { _id: 1, publishedVersionId: 1 } as const;
const PUBLISHED_VERSION_ONLY_PROJECTION = { _id: 0, publishedVersionId: 1 } as const;
const FAVOURITE_SUMMARY_PROJECTION = { _id: 1, name: 1, avatar: 1, intro: 1 } as const;
const PARENT_LINK_PROJECTION = { _id: 1, parentId: 1 } as const;
const FOLDER_STRUCTURE_PROJECTION = { _id: 1, parentId: 1, type: 1 } as const;
const FOLDER_PATH_NODE_PROJECTION = { _id: 1, parentId: 1, name: 1 } as const;
const FOLDER_SCOPE_NODE_PROJECTION = { _id: 1, parentId: 1, type: 1, ancestorIds: 1 } as const;
const TREE_NODE_PROJECTION = { _id: 1, parentId: 1, inheritPermission: 1 } as const;
const BASIC_INFO_PROJECTION = { _id: 1, name: 1, avatar: 1 } as const;
const NAME_AND_DELETED_PROJECTION = { _id: 1, name: 1, deleteTime: 1 } as const;
const AUDIT_SUMMARY_PROJECTION = { _id: 1, name: 1, avatar: 1, type: 1, deleteTime: 1 } as const;
const TRANSFER_ITEM_PROJECTION = { _id: 1, name: 1, type: 1, deleteTime: 1 } as const;
const OWNER_REF_PROJECTION = { _id: 1, tmbId: 1 } as const;
const REFERENCE_SOURCE_NODE_PROJECTION = { _id: 1, type: 1, deleteTime: 1 } as const;
const DELETE_NODE_PROJECTION = { _id: 1, type: 1, avatar: 1 } as const;
const PUBLISHED_META_PROJECTION = {
  _id: 1,
  name: 1,
  avatar: 1,
  type: 1,
  publishedVersionId: 1
} as const;
const PUBLISHED_LOCK_PROJECTION = {
  _id: 1,
  publishedVersionId: 1,
  updateTime: 1
} as const;
const MCP_SUMMARY_PROJECTION = {
  _id: 1,
  name: 1,
  intro: 1,
  publishedVersionId: 1
} as const;
const LEGACY_MCP_CHILD_PROJECTION = { _id: 1, name: 1, intro: 1, modules: 1 } as const;
const WORKFLOW_TOOL_SUMMARY_PROJECTION = {
  _id: 1,
  name: 1,
  intro: 1,
  tmbId: 1,
  type: 1,
  parentId: 1,
  inheritPermission: 1
} as const;
const ADMIN_SEARCH_PROJECTION = {
  _id: 1,
  name: 1,
  intro: 1,
  tmbId: 1,
  teamId: 1
} as const;
const PUBLISHED_LOOKUP_SUMMARY_PROJECTION = {
  _id: 1,
  parentId: 1,
  avatar: 1,
  type: 1,
  name: 1,
  intro: 1,
  tmbId: 1,
  updateTime: 1,
  inheritPermission: 1,
  publishedVersionId: 1
} as const;
const SCHEDULED_TRIGGER_DUE_PROJECTION = {
  _id: 1,
  scheduledTriggerConfig: 1,
  scheduledTriggerNextTime: 1,
  name: 1,
  teamId: 1,
  tmbId: 1,
  publishedVersionId: 1
} as const;
const BASE_LIST_ITEM_PROJECTION = {
  _id: 1,
  parentId: 1,
  avatar: 1,
  type: 1,
  name: 1,
  intro: 1,
  tmbId: 1,
  createTime: 1,
  updateTime: 1,
  pluginData: 1,
  inheritPermission: 1,
  publishedVersionId: 1
} as const;
const PINNED_LIST_ITEM_PROJECTION = {
  ...BASE_LIST_ITEM_PROJECTION,
  isPinned: 1,
  pinnedAt: 1
} as const;
const AVATAR_ONLY_PROJECTION = { avatar: 1 } as const;

const APP_FIELD_SET = new Set<string>(AppFieldNames);

const extractMatchedTotal = (countBuckets: unknown): number => {
  if (!Array.isArray(countBuckets) || countBuckets.length === 0) {
    return 0;
  }
  const first = countBuckets[0];
  if (isPlainRecord(first) && typeof first.total === 'number' && Number.isFinite(first.total)) {
    return first.total;
  }
  return 0;
};

/** App 领域仓储 MongoDB 实现（Phase 1A Mongo 先行收口）。 */
export class MongoAppRepository
  extends MongoRepositoryBase<AppMongoDoc, typeof AppReadSchema>
  implements AppRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: appMongoCollection,
      readSchema: AppReadSchema,
      runtime
    });
  }

  async *iterateDeletionRoots() {
    const cursor = this.model
      .aggregate(markedDeletionRoots(this.collection.name))
      .read('primary')
      .cursor({ batchSize: 100 });
    const schema = AppReadSchema.pick({ _id: true, teamId: true });
    for await (const row of this.iterateRows(cursor, schema)) {
      if (row.teamId) yield { _id: row._id, teamId: row.teamId };
    }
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

  private parseOptionalOid(
    value?: string
  ): { valid: true; oid?: Types.ObjectId } | { valid: false } {
    if (value === undefined || value.length === 0) {
      return { valid: true };
    }
    const oid = this.tryOid(value);
    if (oid === null) {
      return { valid: false };
    }
    return { valid: true, oid };
  }

  private getSubtreeNodeViewConfig(view: AppSubtreeNodeView) {
    switch (view) {
      case 'owner':
        return {
          projection: OWNER_REF_PROJECTION,
          readSchema: AppOwnerRefReadSchema
        };
      case 'referenceSource':
        return {
          projection: REFERENCE_SOURCE_NODE_PROJECTION,
          readSchema: AppReferenceSourceNodeReadSchema
        };
      case 'deleteCleanup':
        return {
          projection: DELETE_NODE_PROJECTION,
          readSchema: AppDeleteNodeReadSchema
        };
    }
  }

  private buildListFilter(filter: AppListFilter): FilterQuery<AppMongoDoc> | null {
    const teamOid = this.tryOid(filter.teamId);
    if (teamOid === null) {
      return null;
    }

    const clauses: FilterQuery<AppMongoDoc>[] = [
      {
        teamId: teamOid,
        deleteTime: null
      }
    ];

    // 1. 解析类型筛选：空数组短路为空，未指定类型且 excludeHidden 时排除 hidden 应用。
    if (filter.types !== undefined) {
      if (filter.types.length === 0) {
        return null;
      }
      clauses.push({
        type: buildEqOrInFilter(filter.types)
      });
    } else if (filter.excludeHidden) {
      clauses.push({
        type: { $ne: 'hidden' }
      });
    }

    // 2. 合并权限集合与显式 appIds（求交集并剔除 excludeAppId）。
    const normalizedAllowed =
      filter.allowedIds !== undefined ? toUniqueEntityIds(filter.allowedIds) : undefined;
    if (normalizedAllowed !== undefined && normalizedAllowed.length === 0) {
      return null;
    }
    const normalizedAppIds =
      filter.appIds !== undefined ? toUniqueEntityIds(filter.appIds) : undefined;
    if (normalizedAppIds !== undefined && normalizedAppIds.length === 0) {
      return null;
    }

    const scopedIds = (() => {
      if (normalizedAllowed !== undefined && normalizedAppIds !== undefined) {
        const allowedSet = new Set(normalizedAllowed);
        return normalizedAppIds.filter((id) => allowedSet.has(id));
      }
      return normalizedAllowed ?? normalizedAppIds;
    })();
    if (scopedIds !== undefined && scopedIds.length === 0) {
      return null;
    }

    const excludedId =
      filter.excludeAppId !== undefined && isValidEntityId(filter.excludeAppId)
        ? normalizeEntityId(filter.excludeAppId)
        : undefined;

    if (scopedIds !== undefined) {
      const effectiveIds =
        excludedId !== undefined ? scopedIds.filter((id) => id !== excludedId) : scopedIds;
      if (effectiveIds.length === 0) {
        return null;
      }
      clauses.push({
        _id: buildEqOrInFilter(effectiveIds.map((id) => this.oid(id)))
      });
    } else if (excludedId !== undefined) {
      clauses.push({
        _id: { $ne: this.oid(excludedId) }
      });
    }

    // 3. 解析创建者筛选。
    if (filter.tmbIds !== undefined) {
      const tmbOids = this.validUniqueOids(filter.tmbIds);
      if (tmbOids.length === 0) {
        return null;
      }
      clauses.push({
        tmbId: buildEqOrInFilter(tmbOids)
      });
    }

    // 4. 解析目录父级作用域。
    if (filter.parentScope !== undefined) {
      switch (filter.parentScope.kind) {
        case 'none':
          break;
        case 'rootOnly':
          clauses.push({ parentId: null });
          break;
        case 'singleParent': {
          const parentOid = this.tryOid(filter.parentScope.parentId);
          if (parentOid === null) {
            return null;
          }
          clauses.push({ parentId: parentOid });
          break;
        }
        case 'parentIds': {
          const parentOids = this.validUniqueOids(filter.parentScope.parentIds);
          if (parentOids.length === 0) {
            return null;
          }
          clauses.push({ parentId: buildEqOrInFilter(parentOids) });
          break;
        }
        case 'rootOrParentIds': {
          const parentOids = this.validUniqueOids(filter.parentScope.parentIds);
          if (parentOids.length === 0) {
            clauses.push({ parentId: null });
          } else {
            clauses.push({
              $or: [{ parentId: null }, { parentId: buildEqOrInFilter(parentOids) }]
            });
          }
          break;
        }
      }
    }

    // 5. 关键词模糊匹配。
    if (filter.searchKey !== undefined && filter.searchKey.length > 0) {
      const regex = new RegExp(replaceRegChars(filter.searchKey), 'i');
      clauses.push({
        $or: [{ name: { $regex: regex } }, { intro: { $regex: regex } }]
      });
    }

    return clauses.length === 1 ? clauses[0] : { $and: clauses };
  }

  private buildPinnedListStages({
    projection,
    sort,
    offset,
    limit
  }: {
    projection: Record<string, 1>;
    sort?: AppListSortEnum;
    offset: number;
    limit?: number;
  }): PipelineStage.FacetPipelineStage[] {
    const sortSpec: Record<string, 1 | -1> = {
      _pinRank: -1,
      ...(sort !== undefined ? APP_LIST_SORT_MONGO_MAP[sort] : { _listSortTime: -1 }),
      _id: -1
    };

    return [
      {
        $addFields: {
          _pinRank: { $cond: [{ $eq: ['$isPinned', true] }, 1, 0] },
          ...(sort === undefined
            ? {
                _listSortTime: { $cond: [{ $eq: ['$isPinned', true] }, '$pinnedAt', '$updateTime'] }
              }
            : {})
        }
      },
      { $sort: sortSpec },
      ...(offset > 0 ? [{ $skip: offset }] : []),
      ...(limit !== undefined && limit > 0 ? [{ $limit: limit }] : []),
      { $project: projection }
    ];
  }

  private parseStrictRows<TSchema extends z.ZodTypeAny>(
    docs: readonly unknown[],
    schema: TSchema
  ): z.output<TSchema>[] {
    return docs.map((doc) => this.parseRow(doc, schema));
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<AppDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const doc = await this.model.findById(oid, undefined, readOpts).lean();
    return this.parseNullable(doc);
  }

  private async findActiveByIdWithSchema<TSchema extends z.ZodTypeAny>(
    { id, teamId, tx, useReadReplica }: { id: string; teamId?: string } & DbReadOptions,
    projection: Record<string, 1> | undefined,
    readSchema: TSchema
  ): Promise<z.output<TSchema> | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const filter: FilterQuery<AppMongoDoc> = {
      _id: oid,
      deleteTime: null
    };
    if (teamId !== undefined) {
      const teamOid = this.tryOid(teamId);
      if (teamOid === null) {
        return null;
      }
      filter.teamId = teamOid;
    }
    const doc = await this.model.findOne(filter, projection, readOpts).lean();
    return this.parseNullable(doc, readSchema);
  }

  async findActiveById(
    params: { id: string; teamId?: string } & DbReadOptions
  ): Promise<AppDTO | null> {
    return this.findActiveByIdWithSchema(params, undefined, AppReadSchema);
  }

  async findActivePublishedMetaById(
    params: { id: string; teamId: string } & DbReadOptions
  ): Promise<AppPublishedMetaDTO | null> {
    return this.findActiveByIdWithSchema(
      params,
      PUBLISHED_META_PROJECTION,
      AppPublishedMetaReadSchema
    );
  }

  async findActivePublishedLockById(
    params: { id: string; teamId: string } & DbReadOptions
  ): Promise<AppPublishedLockDTO | null> {
    return this.findActiveByIdWithSchema(
      params,
      PUBLISHED_LOCK_PROJECTION,
      AppPublishedLockReadSchema
    );
  }

  async findTypeById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<AppTypeEnum | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const doc = await this.model.findById(oid, TYPE_PROJECTION, readOpts).lean();
    const parsed = this.parseNullable(doc, AppTypeReadSchema);
    return parsed?.type ?? null;
  }

  async findNameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const doc = await this.model.findById(oid, NAME_PROJECTION, readOpts).lean();
    const parsed = this.parseNullable(doc, AppNameReadSchema);
    return parsed?.name ?? null;
  }

  async findTmbIdById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const doc = await this.model.findById(oid, TMB_ID_PROJECTION, readOpts).lean();
    const parsed = this.parseNullable(doc, AppTmbIdReadSchema);
    return parsed?.tmbId ?? null;
  }

  async findActiveTeamScopeById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<AppTeamScopeDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const doc = await this.model
      .findOne({ _id: oid, deleteTime: null }, TEAM_SCOPE_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, AppTeamScopeReadSchema);
  }

  async existsDeletedById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) {
      return false;
    }
    const exists = await this.model
      .exists({ _id: oid, deleteTime: { $ne: null } })
      .setOptions(readOpts);
    return Boolean(exists);
  }

  async existsByIdAndTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (oid === null || teamOid === null) {
      return false;
    }
    const doc = await this.model
      .findOne({ _id: oid, teamId: teamOid }, ID_PROJECTION, readOpts)
      .lean();
    return doc !== null;
  }

  async findHiddenIdByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return null;
    }
    const doc = await this.model
      .findOne({ teamId: teamOid, type: 'hidden' }, ID_PROJECTION, readOpts)
      .lean();
    const parsed = this.parseNullable(doc, AppIdReadSchema);
    return parsed?._id ?? null;
  }

  async findPublishedPointerById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<AppPublishedPointerDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const doc = await this.model.findById(oid, PUBLISHED_POINTER_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, AppPublishedPointerReadSchema);
  }

  async findActivePublishedVersionId({
    teamId,
    appId,
    tx,
    useReadReplica
  }: { teamId: string; appId: string } & DbReadOptions): Promise<string | undefined> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    if (teamOid === null || appOid === null) {
      return undefined;
    }
    const doc = await this.model
      .findOne(
        {
          _id: appOid,
          teamId: teamOid,
          deleteTime: null,
          publishedVersionId: { $exists: true, $ne: null }
        },
        PUBLISHED_VERSION_ONLY_PROJECTION,
        readOpts
      )
      .lean();
    if (doc === null) {
      return undefined;
    }
    const parsed = AppPublishedPointerReadSchema.partial().parse(doc);
    return parsed.publishedVersionId;
  }

  async findFavouriteSummaryById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<AppFavouriteSummaryDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const doc = await this.model.findById(oid, FAVOURITE_SUMMARY_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, AppFavouriteSummaryReadSchema);
  }

  async findActiveParentIdById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<{
    _id: string;
    parentId: string | null;
  } | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (oid === null || teamOid === null) {
      return null;
    }
    const doc = await this.model
      .findOne({ _id: oid, teamId: teamOid, deleteTime: null }, PARENT_LINK_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, AppParentLinkReadSchema);
  }

  async findFolderStructureNode({
    id,
    teamId,
    activeOnly,
    folderTypes,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId?: string;
    activeOnly?: boolean;
    folderTypes?: readonly AppTypeEnum[];
  } & DbReadOptions): Promise<AppFolderStructureNodeDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const filter: FilterQuery<AppMongoDoc> = { _id: oid };
    if (teamId !== undefined) {
      const teamOid = this.tryOid(teamId);
      if (teamOid === null) {
        return null;
      }
      filter.teamId = teamOid;
    }
    if (activeOnly) {
      filter.deleteTime = null;
    }
    if (folderTypes !== undefined) {
      if (folderTypes.length === 0) {
        return null;
      }
      filter.type = buildEqOrInFilter(folderTypes);
    }
    const doc = await this.model.findOne(filter, FOLDER_STRUCTURE_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, AppFolderStructureNodeReadSchema);
  }

  async findFolderParentLink({
    id,
    teamId,
    type,
    activeOnly,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    type?: AppTypeEnum;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<AppParentLinkDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (oid === null || teamOid === null) {
      return null;
    }
    const filter: FilterQuery<AppMongoDoc> = {
      _id: oid,
      teamId: teamOid,
      ...(type !== undefined ? { type } : {}),
      ...(activeOnly ? { deleteTime: null } : {})
    };
    const doc = await this.model.findOne(filter, PARENT_LINK_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, AppParentLinkReadSchema);
  }

  async findFolderPathNode({
    id,
    teamId,
    type,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    type: AppTypeEnum;
  } & DbReadOptions): Promise<AppFolderPathNodeDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (oid === null || teamOid === null) {
      return null;
    }
    const doc = await this.model
      .findOne(
        { _id: oid, teamId: teamOid, deleteTime: null, type },
        FOLDER_PATH_NODE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, AppFolderPathNodeReadSchema);
  }

  async findActiveFolderScopeNodeById({
    id,
    teamId,
    types,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    types: readonly AppTypeEnum[];
  } & DbReadOptions): Promise<AppFolderScopeNodeDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (oid === null || teamOid === null || types.length === 0) {
      return null;
    }
    const doc = await this.model
      .findOne(
        {
          _id: oid,
          teamId: teamOid,
          deleteTime: null,
          type: buildEqOrInFilter(types)
        },
        FOLDER_SCOPE_NODE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, AppFolderScopeNodeReadSchema);
  }

  async findAuditSummaryById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<AppAuditSummaryDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const doc = await this.model.findById(oid, AUDIT_SUMMARY_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, AppAuditSummaryReadSchema);
  }

  async listDirectTreeChildren({
    teamId,
    parentIds,
    tx,
    useReadReplica
  }: { teamId: string; parentIds: readonly string[] } & DbReadOptions): Promise<AppTreeNodeDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const parentOids = this.validUniqueOids(parentIds);
    if (teamOid === null || parentOids.length === 0) {
      return [];
    }

    // 权限树级联展开禁止 Warn & Skip 静默丢行，避免遗漏子目录权限同步。
    return this.findManyByInChunks({
      values: parentOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: TREE_NODE_PROJECTION,
      readSchema: AppTreeNodeReadSchema,
      onRowError: 'strict',
      readOpts,
      buildFilter: (parentFilter) => ({
        teamId: teamOid,
        parentId: parentFilter
      })
    });
  }

  async listFolderStructureChildren({
    teamId,
    parentId,
    tx,
    useReadReplica
  }: { teamId: string; parentId: string } & DbReadOptions): Promise<AppFolderStructureNodeDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const parentOid = this.tryOid(parentId);
    if (teamOid === null || parentOid === null) {
      return [];
    }
    const docs = await this.model
      .find({ teamId: teamOid, parentId: parentOid }, FOLDER_STRUCTURE_PROJECTION, readOpts)
      .lean();
    return this.parseStrictRows(docs, AppFolderStructureNodeReadSchema);
  }

  async listFolderLinksByParentIds({
    teamId,
    parentIds,
    type,
    tx,
    useReadReplica
  }: { teamId: string; parentIds: readonly string[]; type: AppTypeEnum } & DbReadOptions): Promise<
    AppParentLinkDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const parentOids = this.validUniqueOids(parentIds);
    if (teamOid === null || parentOids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: parentOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: PARENT_LINK_PROJECTION,
      readSchema: AppParentLinkReadSchema,
      onRowError: 'strict',
      readOpts,
      buildFilter: (parentFilter) => ({
        teamId: teamOid,
        type,
        parentId: parentFilter
      })
    });
  }

  async listFolderScopeNodes({
    teamId,
    types,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    types: readonly AppTypeEnum[];
    ids?: readonly string[];
  } & DbReadOptions): Promise<AppFolderScopeNodeDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || types.length === 0) {
      return [];
    }

    if (ids !== undefined) {
      const idOids = this.validUniqueOids(ids);
      if (idOids.length === 0) {
        return [];
      }
      return this.findManyByInChunks({
        values: idOids,
        chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
        projection: FOLDER_SCOPE_NODE_PROJECTION,
        readSchema: AppFolderScopeNodeReadSchema,
        onRowError: 'strict',
        readOpts,
        buildFilter: (idFilter) => ({
          _id: idFilter,
          teamId: teamOid,
          deleteTime: null,
          type: buildEqOrInFilter(types)
        })
      });
    }

    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          deleteTime: null,
          type: buildEqOrInFilter(types)
        },
        FOLDER_SCOPE_NODE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseStrictRows(docs, AppFolderScopeNodeReadSchema);
  }

  async listDescendantFolderIdsByAncestor({
    teamId,
    type,
    ancestorId,
    tx,
    useReadReplica
  }: { teamId: string; type: AppTypeEnum; ancestorId: string } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const ancestorOid = this.tryOid(ancestorId);
    if (teamOid === null || ancestorOid === null) {
      return [];
    }
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          deleteTime: null,
          type,
          ancestorIds: ancestorOid
        },
        ID_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseStrictRows(docs, AppIdReadSchema).map((row) => row._id);
  }

  async listDirectChildFolderIds({
    teamId,
    type,
    parentIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    type: AppTypeEnum;
    parentIds: readonly string[];
  } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const parentOids = this.validUniqueOids(parentIds);
    if (teamOid === null || parentOids.length === 0) {
      return [];
    }
    const rows = await this.findManyByInChunks({
      values: parentOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: AppIdReadSchema,
      onRowError: 'strict',
      readOpts,
      buildFilter: (parentFilter) => ({
        teamId: teamOid,
        deleteTime: null,
        type,
        parentId: parentFilter
      })
    });
    return rows.map((row) => row._id);
  }

  async existsActiveInFoldersByIds({
    teamId,
    ids,
    parentIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    ids: readonly string[];
    parentIds: readonly string[];
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    const parentOids = this.validUniqueOids(parentIds);
    if (teamOid === null || idOids.length === 0 || parentOids.length === 0) {
      return false;
    }
    const exists = await this.model
      .exists({
        teamId: teamOid,
        deleteTime: null,
        _id: buildEqOrInFilter(idOids),
        parentId: buildEqOrInFilter(parentOids)
      })
      .setOptions(readOpts);
    return Boolean(exists);
  }

  async findSubtreeNodeById<TView extends AppSubtreeNodeView>({
    id,
    view,
    tx,
    useReadReplica
  }: { id: string; view: TView } & DbReadOptions): Promise<AppSubtreeNodeViewMap[TView] | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const { projection, readSchema } = this.getSubtreeNodeViewConfig(view);
    const doc = await this.model.findById(oid, projection, readOpts).lean();
    return this.parseNullable(doc, readSchema) as AppSubtreeNodeViewMap[TView] | null;
  }

  async listSubtreeNodesByParent<TView extends AppSubtreeNodeView>({
    teamId,
    parentId,
    view,
    tx,
    useReadReplica
  }: { teamId: string; parentId: string; view: TView } & DbReadOptions): Promise<
    AppSubtreeNodeViewMap[TView][]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const parentOid = this.tryOid(parentId);
    if (teamOid === null || parentOid === null) {
      return [];
    }
    const { projection, readSchema } = this.getSubtreeNodeViewConfig(view);
    const docs = await this.model
      .find({ teamId: teamOid, parentId: parentOid }, projection, readOpts)
      .lean();
    // 子树遍历严禁静默跳过坏行（会导致级联删除/转主漏掉整支后代）。
    return this.parseStrictRows(docs, readSchema) as AppSubtreeNodeViewMap[TView][];
  }

  async listParentLinksByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<AppParentLinkDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }
    const docs = await this.model
      .find({ teamId: teamOid }, PARENT_LINK_PROJECTION, readOpts)
      .lean();
    return this.parseStrictRows(docs, AppParentLinkReadSchema);
  }

  async findActiveIdsByTeamAndIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || idOids.length === 0) {
      return [];
    }
    const rows = await this.findManyByInChunks({
      values: idOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: AppIdReadSchema,
      onRowError: 'strict',
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: teamOid,
        deleteTime: null
      })
    });
    return rows.map((row) => row._id);
  }

  async listDeletedIdsByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || idOids.length === 0) {
      return [];
    }
    const rows = await this.findManyByInChunks({
      values: idOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: AppIdReadSchema,
      onRowError: 'strict',
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: teamOid,
        deleteTime: { $ne: null }
      })
    });
    return rows.map((row) => row._id);
  }

  async listWorkflowToolIdsByTeamAndIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || idOids.length === 0) {
      return [];
    }
    const rows = await this.findManyByInChunks({
      values: idOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: AppIdReadSchema,
      onRowError: 'strict',
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: teamOid,
        type: 'plugin'
      })
    });
    return rows.map((row) => row._id);
  }

  async listBasicInfoByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<AppBasicInfoDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0) {
      return [];
    }
    let teamOid: Types.ObjectId | undefined;
    if (teamId !== undefined) {
      const parsed = this.tryOid(teamId);
      if (parsed === null) {
        return [];
      }
      teamOid = parsed;
    }

    return this.findManyByInChunks({
      values: idOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: BASIC_INFO_PROJECTION,
      readSchema: AppBasicInfoReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        ...(teamOid !== undefined ? { teamId: teamOid } : {})
      })
    });
  }

  async listNameAndDeletedByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<AppNameAndDeletedDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0) {
      return [];
    }
    return this.findManyByInChunks({
      values: idOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: NAME_AND_DELETED_PROJECTION,
      readSchema: AppNameAndDeletedReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter
      })
    });
  }

  async listAuditSummariesByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<AppAuditSummaryDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || idOids.length === 0) {
      return [];
    }
    return this.findManyByInChunks({
      values: idOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: AUDIT_SUMMARY_PROJECTION,
      readSchema: AppAuditSummaryReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        _id: idFilter
      })
    });
  }

  async listTransferItemsByOwner({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: { teamId: string; tmbId: string } & DbReadOptions): Promise<AppTransferItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return [];
    }
    const docs = await this.model
      .find({ teamId: teamOid, tmbId: tmbOid }, TRANSFER_ITEM_PROJECTION, readOpts)
      .lean();
    return this.parseStrictRows(docs, AppTransferItemReadSchema);
  }

  async listOwnerRefsByTeam({
    teamId,
    ids,
    activeOnly,
    tx,
    useReadReplica
  }: { teamId: string; ids?: readonly string[]; activeOnly?: boolean } & DbReadOptions): Promise<
    AppOwnerRefDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    if (ids !== undefined) {
      const idOids = this.validUniqueOids(ids);
      if (idOids.length === 0) {
        return [];
      }
      return this.findManyByInChunks({
        values: idOids,
        chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
        projection: OWNER_REF_PROJECTION,
        readSchema: AppOwnerRefReadSchema,
        onRowError: 'strict',
        readOpts,
        buildFilter: (idFilter) => ({
          teamId: teamOid,
          _id: idFilter,
          ...(activeOnly ? { deleteTime: null } : {})
        })
      });
    }

    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          ...(activeOnly ? { deleteTime: null } : {})
        },
        OWNER_REF_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseStrictRows(docs, AppOwnerRefReadSchema);
  }

  async listByTeamAndIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<AppDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || idOids.length === 0) {
      return [];
    }
    return this.findManyByInChunks({
      values: idOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      readSchema: AppReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        _id: idFilter
      })
    });
  }

  async listPartialByTeamAndIds({
    teamId,
    ids,
    fields,
    tx,
    useReadReplica
  }: {
    teamId: string;
    ids: readonly string[];
    fields: readonly AppField[];
  } & DbReadOptions): Promise<AppPartialDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || idOids.length === 0) {
      return [];
    }
    const projection: Record<string, 1> = { _id: 1 };
    for (const field of fields) {
      if (APP_FIELD_SET.has(field)) {
        projection[field] = 1;
      }
    }

    return this.findManyByInChunks({
      values: idOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection,
      readSchema: AppPartialReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        _id: idFilter
      })
    });
  }

  async listLegacyMcpChildApps({
    teamId,
    parentId,
    tx,
    useReadReplica
  }: { teamId: string; parentId: string } & DbReadOptions): Promise<AppLegacyMcpChildDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const parentOid = this.tryOid(parentId);
    if (teamOid === null || parentOid === null) {
      return [];
    }
    const docs = await this.model
      .find({ teamId: teamOid, parentId: parentOid }, LEGACY_MCP_CHILD_PROJECTION, readOpts)
      .lean();
    return this.parseList(docs, AppLegacyMcpChildReadSchema);
  }

  private async listByIdsAndTypes<TSchema extends z.ZodTypeAny>(
    {
      ids,
      types,
      tx,
      useReadReplica
    }: { ids: readonly string[]; types: readonly AppTypeEnum[] } & DbReadOptions,
    projection: Record<string, 1> | undefined,
    readSchema: TSchema
  ): Promise<z.output<TSchema>[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0 || types.length === 0) {
      return [];
    }
    return this.findManyByInChunks({
      values: idOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      ...(projection !== undefined ? { projection } : {}),
      readSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        type: buildEqOrInFilter(types)
      })
    });
  }

  async listMcpSummariesByIds(
    params: { ids: readonly string[]; types: readonly AppTypeEnum[] } & DbReadOptions
  ): Promise<AppMcpSummaryDTO[]> {
    return this.listByIdsAndTypes(params, MCP_SUMMARY_PROJECTION, AppMcpSummaryReadSchema);
  }

  async listMcpAppsByIds(
    params: { ids: readonly string[]; types: readonly AppTypeEnum[] } & DbReadOptions
  ): Promise<AppDTO[]> {
    return this.listByIdsAndTypes(params, undefined, AppReadSchema);
  }

  async listActiveWorkflowTools({
    teamId,
    types,
    tx,
    useReadReplica
  }: { teamId: string; types: readonly AppTypeEnum[] } & DbReadOptions): Promise<
    AppWorkflowToolSummaryDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || types.length === 0) {
      return [];
    }
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          type: buildEqOrInFilter(types),
          deleteTime: null
        },
        WORKFLOW_TOOL_SUMMARY_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, AppWorkflowToolSummaryReadSchema);
  }

  async listFavouriteSummariesByTeamAndIds({
    teamId,
    ids,
    nameSearch,
    tx,
    useReadReplica
  }: {
    teamId: string;
    ids: readonly string[];
    nameSearch?: string;
  } & DbReadOptions): Promise<AppFavouriteSummaryDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || idOids.length === 0) {
      return [];
    }
    const nameMatch =
      nameSearch !== undefined && nameSearch.length > 0
        ? { name: { $regex: nameSearch, $options: 'i' } }
        : {};
    return this.findManyByInChunks({
      values: idOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: FAVOURITE_SUMMARY_PROJECTION,
      readSchema: AppFavouriteSummaryReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        _id: idFilter,
        ...nameMatch
      })
    });
  }

  async listSystemWorkflowTools({
    searchKey,
    limit,
    tx,
    useReadReplica
  }: { searchKey?: string; limit: number } & DbReadOptions): Promise<AppBasicInfoDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const safeLimit = clampQueryLimit(limit, { defaultLimit: 100, maxLimit: 200 });
    const filter: FilterQuery<AppMongoDoc> = {
      type: 'plugin',
      ...(searchKey !== undefined && searchKey.length > 0
        ? {
            $or: [
              { name: { $regex: new RegExp(replaceRegChars(searchKey), 'i') } },
              { intro: { $regex: new RegExp(replaceRegChars(searchKey), 'i') } },
              ...(isValidEntityId(searchKey) ? [{ _id: this.oid(searchKey) }] : [])
            ]
          }
        : {})
    };
    const docs = await this.model
      .find(filter, BASIC_INFO_PROJECTION, {
        ...readOpts,
        // 与 OceanBase `ORDER BY update_time DESC, _id DESC` 对齐同毫秒稳定排序，避免截断边界选错工具。
        sort: { updateTime: -1, _id: -1 },
        limit: safeLimit
      })
      .lean();
    return this.parseList(docs, AppBasicInfoReadSchema);
  }

  async listTreeLinksForFilter({
    filter,
    tx,
    useReadReplica
  }: { filter: AppListFilter } & DbReadOptions): Promise<AppFolderStructureNodeDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const mongoFilter = this.buildListFilter(filter);
    if (mongoFilter === null) {
      return [];
    }
    const docs = await this.model.find(mongoFilter, FOLDER_STRUCTURE_PROJECTION, readOpts).lean();
    return this.parseStrictRows(docs, AppFolderStructureNodeReadSchema);
  }

  async listListItemsByIds({
    teamId,
    ids,
    includePinnedFields = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    ids: readonly string[];
    includePinnedFields?: boolean;
  } & DbReadOptions): Promise<AppListItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || idOids.length === 0) {
      return [];
    }
    const projection = includePinnedFields
      ? PINNED_LIST_ITEM_PROJECTION
      : BASE_LIST_ITEM_PROJECTION;

    return this.findManyByInChunks({
      values: idOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection,
      readSchema: AppListItemReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: teamOid,
        deleteTime: null
      })
    });
  }

  async findList({
    filter,
    sort,
    pinnedFirst = false,
    limit,
    includePinnedFields = false,
    tx,
    useReadReplica
  }: {
    filter: AppListFilter;
    sort?: AppListSortEnum;
    pinnedFirst?: boolean;
    limit?: number;
    includePinnedFields?: boolean;
  } & DbReadOptions): Promise<AppListItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const mongoFilter = this.buildListFilter(filter);
    if (mongoFilter === null) {
      return [];
    }

    const projection = includePinnedFields
      ? PINNED_LIST_ITEM_PROJECTION
      : BASE_LIST_ITEM_PROJECTION;
    const boundedLimit =
      limit !== undefined && Number.isFinite(limit) && limit > 0
        ? Math.min(Math.trunc(limit), Number.MAX_SAFE_INTEGER)
        : undefined;

    if (!pinnedFirst) {
      const sortSpec: Record<string, 1 | -1> = {
        ...APP_LIST_SORT_MONGO_MAP[sort ?? AppListSortEnum.updateTimeDesc],
        _id: -1
      };
      const docs = await this.model
        .find(mongoFilter, projection, {
          ...readOpts,
          sort: sortSpec,
          ...(boundedLimit !== undefined ? { limit: boundedLimit } : {})
        })
        .lean();
      return this.parseList(docs, AppListItemReadSchema);
    }

    const docs = await this.model.aggregate(
      [
        { $match: mongoFilter },
        ...this.buildPinnedListStages({
          projection,
          sort,
          offset: 0,
          limit: boundedLimit
        })
      ],
      readOpts
    );
    return this.parseList(docs, AppListItemReadSchema);
  }

  async findListPage({
    filter,
    sort,
    pinnedFirst = false,
    offset,
    limit,
    includePinnedFields = false,
    tx,
    useReadReplica
  }: {
    filter: AppListFilter;
    sort?: AppListSortEnum;
    pinnedFirst?: boolean;
    offset: number;
    limit: number;
    includePinnedFields?: boolean;
  } & DbReadOptions): Promise<{ list: AppListItemDTO[]; total: number }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (!Number.isFinite(limit) || limit <= 0) {
      return { list: [], total: 0 };
    }
    const mongoFilter = this.buildListFilter(filter);
    if (mongoFilter === null) {
      return { list: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = Math.min(Math.trunc(limit), Number.MAX_SAFE_INTEGER);
    const effectiveLimit =
      safeOffset >= Number.MAX_SAFE_INTEGER
        ? 0
        : Math.min(safeLimit, Number.MAX_SAFE_INTEGER - safeOffset);
    const projection = includePinnedFields
      ? PINNED_LIST_ITEM_PROJECTION
      : BASE_LIST_ITEM_PROJECTION;

    if (!pinnedFirst) {
      const sortSpec: Record<string, 1 | -1> = {
        ...APP_LIST_SORT_MONGO_MAP[sort ?? AppListSortEnum.updateTimeDesc],
        _id: -1
      };
      if (effectiveLimit === 0) {
        const total = await this.model.countDocuments(mongoFilter, readOpts);
        return { list: [], total };
      }
      const [docs, total] = await this.runMongoReadPair({
        readOpts,
        runFirst: () =>
          this.model
            .find(mongoFilter, projection, {
              ...readOpts,
              sort: sortSpec,
              skip: safeOffset,
              limit: effectiveLimit
            })
            .lean(),
        runSecond: () => this.model.countDocuments(mongoFilter, readOpts)
      });
      return {
        list: this.parseList(docs, AppListItemReadSchema),
        total
      };
    }

    if (effectiveLimit === 0) {
      const total = await this.model.countDocuments(mongoFilter, readOpts);
      return { list: [], total };
    }
    const [page] = await this.model.aggregate(
      [
        { $match: mongoFilter },
        {
          $facet: {
            list: this.buildPinnedListStages({
              projection,
              sort,
              offset: safeOffset,
              limit: effectiveLimit
            }),
            count: [{ $count: 'total' }]
          }
        }
      ],
      readOpts
    );

    if (!isPlainRecord(page)) {
      return { list: [], total: 0 };
    }
    const rawList = Array.isArray(page.list) ? page.list : [];
    return {
      list: this.parseList(rawList, AppListItemReadSchema),
      total: extractMatchedTotal(page.count)
    };
  }

  async findAdminSearchPage({
    teamId,
    appId,
    appName,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId?: string;
    appId?: string;
    appName?: string;
    offset: number;
    limit: number;
  } & DbReadOptions): Promise<{ list: AppAdminSearchItemDTO[]; total: number }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const parsedTeamId = this.parseOptionalOid(teamId);
    const parsedAppId = this.parseOptionalOid(appId);
    if (!parsedTeamId.valid || !parsedAppId.valid) {
      return { list: [], total: 0 };
    }

    const match: FilterQuery<AppMongoDoc> = {
      ...(parsedAppId.oid !== undefined ? { _id: parsedAppId.oid } : {}),
      ...(parsedTeamId.oid !== undefined ? { teamId: parsedTeamId.oid } : {}),
      ...(appName !== undefined && appName.length > 0
        ? { name: new RegExp(replaceRegChars(appName), 'i') }
        : {})
    };

    return this.findOffsetPage({
      filter: match,
      projection: ADMIN_SEARCH_PROJECTION,
      sort: { _id: -1 },
      offset,
      limit,
      defaultLimit: 20,
      maxLimit: 500,
      readSchema: AppAdminSearchItemReadSchema,
      readOpts
    });
  }

  iterateTeamPublishedVersionIds({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): AsyncGenerator<string> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);

    const buildRangeQuery = (effectiveReadOpts: MongoReadOpts) => {
      const prefix = { teamId: teamOid!, deleteTime: null };
      // 非稀疏索引把缺失 deleteTime 与 null 写成相同键，显式前缀 range scan 避免 FETCH。
      return this.model
        .find({}, PUBLISHED_VERSION_ONLY_PROJECTION, {
          ...effectiveReadOpts,
          hint: { teamId: 1, deleteTime: 1, publishedVersionId: 1 },
          min: { ...prefix, publishedVersionId: new mongo.MinKey() },
          max: { ...prefix, publishedVersionId: new mongo.MaxKey() }
        })
        .lean();
    };

    if (tx !== undefined) {
      return (async function* () {
        if (teamOid === null) {
          return;
        }
        const docs = await buildRangeQuery(readOpts);
        for (const doc of docs) {
          const parsed = AppPublishedPointerReadSchema.partial().safeParse(doc);
          if (parsed.success && parsed.data.publishedVersionId !== undefined) {
            yield parsed.data.publishedVersionId;
          }
        }
      })();
    }

    const nonTxReadOpts = this.readOpts({ useReadReplica });
    return (async function* () {
      if (teamOid === null) {
        return;
      }
      const cursor = buildRangeQuery(nonTxReadOpts).cursor();
      try {
        for await (const rawDoc of cursor) {
          const parsed = AppPublishedPointerReadSchema.partial().safeParse(rawDoc);
          if (parsed.success && parsed.data.publishedVersionId !== undefined) {
            yield parsed.data.publishedVersionId;
          }
        }
      } finally {
        await cursor.close();
      }
    })();
  }

  async findTeamPublishedAppPointerPage({
    teamId,
    afterAppId,
    limit,
    tx,
    useReadReplica
  }: { teamId: string; afterAppId?: string; limit: number } & DbReadOptions): Promise<
    AppPublishedPointerDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }
    const parsedAfter = this.parseOptionalOid(afterAppId);
    if (!parsedAfter.valid) {
      return [];
    }
    const safeLimit = clampQueryLimit(limit, { defaultLimit: 100, maxLimit: 1000 });
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          deleteTime: null,
          publishedVersionId: { $exists: true, $ne: null },
          ...(parsedAfter.oid !== undefined ? { _id: { $gt: parsedAfter.oid } } : {})
        },
        PUBLISHED_POINTER_PROJECTION,
        {
          ...readOpts,
          sort: { _id: 1 },
          limit: safeLimit
        }
      )
      .lean();
    return this.parseList(docs, AppPublishedPointerReadSchema);
  }

  async listPublishedAppsByTeam({
    teamId,
    ids,
    tx,
    useReadReplica
  }: Parameters<AppRepository['listPublishedAppsByTeam']>[0]): Promise<
    AppPublishedLookupSummaryDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const appOids = ids === undefined ? undefined : this.validUniqueOids(ids);
    if (teamOid === null || appOids?.length === 0) {
      return [];
    }
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          ...(appOids && { _id: { $in: appOids } }),
          deleteTime: null,
          publishedVersionId: { $exists: true, $ne: null }
        },
        PUBLISHED_LOOKUP_SUMMARY_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, AppPublishedLookupSummaryReadSchema);
  }

  async listModelIssueCandidates({
    teamId,
    category,
    tx,
    useReadReplica
  }: Parameters<AppRepository['listModelIssueCandidates']>[0]): Promise<
    AppModelIssueCandidateDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) return [];
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          deleteTime: null,
          type: category === 'agent' ? { $in: AppTypeList } : AppTypeEnum.workflowTool,
          'modelIssues.0': { $exists: true }
        },
        { ...PUBLISHED_LOOKUP_SUMMARY_PROJECTION, modelIssues: 1 },
        readOpts
      )
      .sort({ updateTime: -1, _id: -1 })
      .lean();
    return this.parseList(docs, AppModelIssueCandidateReadSchema);
  }

  async findModelIssueScanPage({
    teamId,
    afterAppId,
    existingModelIds,
    limit
  }: Parameters<AppRepository['findModelIssueScanPage']>[0]): Promise<AppModelIssueScanRow[]> {
    const readOpts = this.readOpts({ forcePrimary: true });
    const teamOid = teamId === undefined ? undefined : this.tryOid(teamId);
    const after = this.parseOptionalOid(afterAppId);
    if (teamOid === null || !after.valid) return [];
    const safeLimit = Number.isFinite(limit)
      ? Math.min(Math.abs(Math.trunc(limit)), Number.MAX_SAFE_INTEGER)
      : 0;
    const docs = await this.model
      .find(
        {
          // 分页前排除无法按团队归属写回的记录，避免解析后页长缩短导致漏扫。
          teamId: {
            $type: 'objectId',
            $not: { $type: 'array' },
            ...(teamOid !== undefined ? { $eq: teamOid } : {})
          },
          deleteTime: null,
          type: { $in: PUBLISHED_MODEL_APP_TYPES },
          publishedVersionId: { $exists: true, $ne: null },
          ...(after.oid && { _id: { $gt: after.oid } }),
          ...(existingModelIds && {
            'modelIssues.0': { $exists: true },
            'modelIssues.modelId': { $in: existingModelIds }
          })
        },
        MODEL_ISSUE_SCAN_PROJECTION,
        readOpts
      )
      .sort({ _id: 1 })
      .limit(safeLimit)
      .lean();
    return docs.map((doc) => AppModelIssueScanReadSchema.parse(doc));
  }

  async findModelIssueScanRow({
    _id,
    teamId,
    publishedVersionId
  }: Parameters<AppRepository['findModelIssueScanRow']>[0]): Promise<AppModelIssueScanRow | null> {
    const readOpts = this.readOpts({ forcePrimary: true });
    if (!publishedVersionId) return null;
    const doc = await this.model
      .findOne(
        {
          _id: this.oid(_id),
          teamId: this.oid(teamId),
          deleteTime: null,
          type: { $in: PUBLISHED_MODEL_APP_TYPES },
          publishedVersionId: this.oid(publishedVersionId)
        },
        MODEL_ISSUE_SCAN_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, AppModelIssueScanReadSchema);
  }

  async updateModelIssuesIfCurrent({
    expected,
    patch,
    matchUpdateTime = false,
    tx
  }: Parameters<AppRepository['updateModelIssuesIfCurrent']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const { _id, teamId, publishedVersionId, updateTime } = expected;
    if (!publishedVersionId) return false;
    const { matchedCount } = await this.model.collection.updateOne(
      {
        _id: this.oid(_id),
        teamId: this.oid(teamId),
        deleteTime: null,
        publishedVersionId: this.oid(publishedVersionId),
        ...(matchUpdateTime &&
          (updateTime === undefined
            ? { updateTime: { $exists: false } }
            : { $expr: { $eq: ['$updateTime', { $literal: updateTime }] } }))
      },
      buildModelIssueUpdatePipeline(patch),
      txOpts
    );
    return matchedCount === 1;
  }

  async listDueScheduledTriggers({
    now,
    tx,
    useReadReplica
  }: { now: Date } & DbReadOptions): Promise<AppScheduledTriggerDueDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const docs = await this.model
      .find(
        {
          scheduledTriggerConfig: { $exists: true },
          scheduledTriggerNextTime: { $lte: now }
        },
        SCHEDULED_TRIGGER_DUE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, AppScheduledTriggerDueReadSchema);
  }

  async count({
    teamId,
    teamIds,
    types,
    tx,
    useReadReplica
  }: AppCountFilter & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (types !== undefined && types.length === 0) {
      return 0;
    }
    const baseFilter: FilterQuery<AppMongoDoc> =
      types !== undefined ? { type: buildEqOrInFilter(types) } : {};

    const scopedTeamIds = resolveEntityIdScope({ singleId: teamId, multiIds: teamIds });
    if (scopedTeamIds === null) {
      return 0;
    }
    if (scopedTeamIds !== undefined) {
      const teamOids = scopedTeamIds.map((id) => this.oid(id));
      let total = 0;
      for (const chunk of this.chunkBatch(teamOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
        total += await this.model.countDocuments(
          { ...baseFilter, teamId: buildEqOrInFilter(chunk) },
          readOpts
        );
      }
      return total;
    }

    return this.model.countDocuments(baseFilter, readOpts);
  }

  async create({ data, tx }: { data: CreateAppWriteInput } & DbWriteOptions): Promise<AppDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateAppWriteSchema.parse(data);

    const doc: Record<string, unknown> = {
      teamId: this.oid(parsed.teamId),
      tmbId: this.oid(parsed.tmbId),
      name: parsed.name,
      type: parsed.type
    };
    if (parsed.parentId !== undefined) {
      doc.parentId = parsed.parentId === null ? null : this.oid(parsed.parentId);
    }
    if (parsed.ancestorIds !== undefined) {
      doc.ancestorIds = parsed.ancestorIds.map((id) => this.oid(id));
    }
    if (parsed.version !== undefined) {
      doc.version = parsed.version;
    }
    if (parsed.avatar !== undefined) {
      doc.avatar = parsed.avatar;
    }
    if (parsed.intro !== undefined) {
      doc.intro = parsed.intro;
    }
    if (parsed.pluginData !== undefined) {
      doc.pluginData = parsed.pluginData;
    }
    if (parsed.templateId !== undefined) {
      doc.templateId = parsed.templateId;
    }
    if (parsed.inheritPermission !== undefined) {
      doc.inheritPermission = parsed.inheritPermission;
    }

    return this.createOne({ doc, txOpts });
  }

  async updatePublishedVersionAndNodeVersion({
    id,
    versionId,
    modelIssues,
    tx
  }: Parameters<AppRepository['updatePublishedVersionAndNodeVersion']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const appOid = this.tryOid(id);
    const versionOid = this.tryOid(versionId);
    if (appOid === null || versionOid === null) {
      return false;
    }
    const result = await this.model.updateOne(
      { _id: appOid },
      modelIssuesUpdate(
        {
          publishedVersionId: versionOid,
          'pluginData.nodeVersion': versionOid.toHexString()
        },
        modelIssues
      ),
      txOpts
    );
    return result.matchedCount === 1;
  }

  async updateTypeById({
    id,
    type,
    updateTime,
    tx
  }: { id: string; type: AppTypeEnum; updateTime?: Date } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const oid = this.tryOid(id);
    if (oid === null) {
      return false;
    }
    const result = await this.model.updateOne(
      { _id: oid },
      {
        $set: {
          type,
          updateTime: updateTime ?? new Date()
        }
      },
      txOpts
    );
    return result.matchedCount === 1;
  }

  async updateMetadataAndReturnPreviousAvatar({
    id,
    data,
    tx
  }: { id: string; data: UpdateAppMetadataWriteInput } & DbWriteOptions): Promise<{
    previousAvatar?: string;
  } | null> {
    const txOpts = this.txOpts(tx);
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const parsed = UpdateAppMetadataWriteSchema.parse(data);
    const setPayload: Record<string, unknown> = {
      updateTime: parsed.updateTime
    };
    if (parsed.name !== undefined && parsed.name.length > 0) {
      setPayload.name = parsed.name;
    }
    if (parsed.type !== undefined) {
      setPayload.type = parsed.type;
    }
    if (parsed.avatar !== undefined && parsed.avatar.length > 0) {
      setPayload.avatar = parsed.avatar;
    }
    if (parsed.intro !== undefined) {
      setPayload.intro = parsed.intro;
    }

    const previous = await this.model
      .findOneAndUpdate(
        { _id: oid, deleteTime: null },
        { $set: setPayload },
        {
          ...txOpts,
          returnDocument: 'before',
          projection: AVATAR_ONLY_PROJECTION
        }
      )
      .lean();
    if (previous === null) {
      return null;
    }
    return {
      previousAvatar: typeof previous.avatar === 'string' ? previous.avatar : undefined
    };
  }

  async updateAvatarByParent({
    teamId,
    parentId,
    avatar,
    tx
  }: { teamId: string; parentId: string; avatar: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const parentOid = this.tryOid(parentId);
    if (teamOid === null || parentOid === null) {
      return 0;
    }
    const result = await this.model.updateMany(
      { parentId: parentOid, teamId: teamOid },
      { $set: { avatar } },
      txOpts
    );
    return result.modifiedCount;
  }

  async moveById({
    id,
    parentId,
    ancestorIds,
    inheritPermission,
    updateTime,
    tx
  }: MoveAppWriteInput & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = MoveAppWriteSchema.parse({
      id,
      parentId,
      ancestorIds,
      inheritPermission,
      updateTime
    });
    const setPayload: Record<string, unknown> = {
      parentId: parsed.parentId === null ? null : this.oid(parsed.parentId),
      updateTime: parsed.updateTime
    };
    if (parsed.ancestorIds !== undefined) {
      setPayload.ancestorIds = parsed.ancestorIds.map((item) => this.oid(item));
    }
    if (parsed.inheritPermission !== undefined) {
      setPayload.inheritPermission = parsed.inheritPermission;
    }
    const result = await this.model.updateOne(
      { _id: this.oid(parsed.id) },
      { $set: setPayload },
      txOpts
    );
    return result.matchedCount === 1;
  }

  async bulkUpdateFolderAncestorIds({
    teamId,
    type,
    updates,
    tx
  }: {
    teamId: string;
    type: AppTypeEnum;
    updates: readonly { id: string; ancestorIds: readonly string[] }[];
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || updates.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(updates)) {
      const operations: AnyBulkWriteOperation<AppMongoDoc>[] = [];
      for (const item of chunk) {
        const oid = this.tryOid(item.id);
        if (oid === null) {
          continue;
        }
        operations.push({
          updateOne: {
            filter: { _id: oid, teamId: teamOid, type },
            update: {
              $set: {
                ancestorIds: item.ancestorIds.map((ancestorId) => this.oid(ancestorId))
              }
            }
          }
        });
      }
      if (operations.length > 0) {
        await this.model.bulkWrite(operations, txOpts);
      }
    }
  }

  async setInheritPermission({
    id,
    teamId,
    inheritPermission,
    tx
  }: {
    id: string;
    teamId?: string;
    inheritPermission: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const oid = this.tryOid(id);
    if (oid === null) {
      return false;
    }
    const filter: FilterQuery<AppMongoDoc> = { _id: oid };
    if (teamId !== undefined) {
      const teamOid = this.tryOid(teamId);
      if (teamOid === null) {
        return false;
      }
      filter.teamId = teamOid;
    }
    const result = await this.model.updateOne(filter, { $set: { inheritPermission } }, txOpts);
    return result.matchedCount === 1;
  }

  async touchUpdateTimeById({
    id,
    updateTime,
    tx
  }: { id: string; updateTime?: Date } & DbWriteOptions): Promise<{
    _id: string;
    parentId: string | null;
  } | null> {
    const txOpts = this.txOpts(tx);
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }
    const doc = await this.model
      .findOneAndUpdate(
        { _id: oid },
        { $set: { updateTime: updateTime ?? new Date() } },
        {
          ...txOpts,
          returnDocument: 'after',
          projection: PARENT_LINK_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(doc, AppParentLinkReadSchema);
  }

  async updatePublishedVersionOnPublish({
    tx,
    ...input
  }: PublishAppStateWriteInput & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = PublishAppStateWriteSchema.parse(input);
    const setPayload: Record<string, unknown> = {
      updateTime: parsed.updateTime,
      version: parsed.version,
      'pluginData.nodeVersion': parsed.nodeVersionId
    };
    if (parsed.publishedVersionId !== undefined) {
      setPayload.publishedVersionId = this.oid(parsed.publishedVersionId);
    }
    if (parsed.scheduledTriggerConfig !== undefined) {
      setPayload.scheduledTriggerConfig = parsed.scheduledTriggerConfig;
    }
    if (parsed.scheduledTriggerNextTime !== undefined) {
      setPayload.scheduledTriggerNextTime = parsed.scheduledTriggerNextTime;
    }

    const modelUpdate = modelIssuesUpdate(setPayload, parsed.modelIssues);
    const update = parsed.clearScheduledTrigger
      ? {
          ...modelUpdate,
          $unset: {
            ...modelUpdate.$unset,
            scheduledTriggerConfig: '',
            scheduledTriggerNextTime: ''
          }
        }
      : modelUpdate;

    const result = await this.model.updateOne({ _id: this.oid(parsed.id) }, update, txOpts);
    return result.matchedCount === 1;
  }

  async casUpdatePublishedVersionPointer({
    teamId,
    appId,
    expectedVersionId,
    newVersionId,
    updateTime,
    modelIssues,
    tx
  }: Parameters<AppRepository['casUpdatePublishedVersionPointer']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    const expectedVersionOid = this.tryOid(expectedVersionId);
    const newVersionOid = this.tryOid(newVersionId);
    if (
      teamOid === null ||
      appOid === null ||
      expectedVersionOid === null ||
      newVersionOid === null
    ) {
      return false;
    }
    const result = await this.model.updateOne(
      {
        _id: appOid,
        teamId: teamOid,
        deleteTime: null,
        publishedVersionId: expectedVersionOid
      },
      modelIssuesUpdate(
        {
          publishedVersionId: newVersionOid,
          updateTime,
          'pluginData.nodeVersion': newVersionOid.toHexString()
        },
        modelIssues
      ),
      txOpts
    );
    return result.modifiedCount === 1;
  }

  async casTouchUpdateTimeForPublishedVersion({
    teamId,
    appId,
    expectedVersionId,
    nextUpdateTime,
    modelIssues,
    tx
  }: Parameters<AppRepository['casTouchUpdateTimeForPublishedVersion']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    const expectedVersionOid = this.tryOid(expectedVersionId);
    if (teamOid === null || appOid === null || expectedVersionOid === null) {
      return false;
    }
    const result = await this.model.updateOne(
      {
        _id: appOid,
        teamId: teamOid,
        deleteTime: null,
        publishedVersionId: expectedVersionOid
      },
      modelIssuesUpdate({ updateTime: nextUpdateTime }, modelIssues),
      txOpts
    );
    return result.modifiedCount === 1;
  }

  async repairOrTouchPublishedVersion({
    appId,
    expectedPublishedVersionId,
    repairPublishedVersionId,
    updateTime,
    tx
  }: {
    appId: string;
    expectedPublishedVersionId?: string;
    repairPublishedVersionId?: string;
    updateTime: Date;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return false;
    }

    const filter: FilterQuery<AppMongoDoc> | null = (() => {
      if (expectedPublishedVersionId !== undefined) {
        const expectedOid = this.tryOid(expectedPublishedVersionId);
        return expectedOid !== null ? { _id: appOid, publishedVersionId: expectedOid } : null;
      }
      return {
        _id: appOid,
        $or: [{ publishedVersionId: null }, { publishedVersionId: { $exists: false } }]
      };
    })();
    if (filter === null) {
      return false;
    }

    const setPayload: Record<string, unknown> = { updateTime };
    if (repairPublishedVersionId !== undefined) {
      const repairOid = this.tryOid(repairPublishedVersionId);
      if (repairOid === null) {
        return false;
      }
      setPayload.publishedVersionId = repairOid;
    }

    const result = await this.model.updateOne(filter, { $set: setPayload }, txOpts);
    return result.matchedCount === 1;
  }

  async updateScheduledTriggerNextTime({
    appId,
    expectedPublishedVersionId,
    expectedNextTime,
    nextTime,
    tx
  }: {
    appId: string;
    expectedPublishedVersionId?: string;
    expectedNextTime?: Date;
    nextTime: Date | null;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return false;
    }
    const publishedVersionFilter =
      expectedPublishedVersionId !== undefined ? this.tryOid(expectedPublishedVersionId) : null;
    if (expectedPublishedVersionId !== undefined && publishedVersionFilter === null) {
      return false;
    }

    const filter: FilterQuery<AppMongoDoc> = {
      _id: appOid,
      publishedVersionId: publishedVersionFilter,
      scheduledTriggerNextTime: expectedNextTime
    };
    const update =
      nextTime !== null
        ? { $set: { scheduledTriggerNextTime: nextTime } }
        : { $unset: { scheduledTriggerNextTime: '' } };

    const result = await this.model.updateOne(filter, update, txOpts);
    return result.modifiedCount === 1;
  }

  async updatePin({
    teamId,
    appId,
    isPinned,
    pinnedAt,
    tx
  }: {
    teamId: string;
    appId: string;
    isPinned: boolean;
    pinnedAt?: Date;
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    if (teamOid === null || appOid === null) {
      return;
    }

    if (isPinned) {
      await this.model.updateOne(
        {
          _id: appOid,
          teamId: teamOid,
          deleteTime: null,
          isPinned: { $ne: true }
        },
        {
          $set: {
            isPinned: true,
            pinnedAt: pinnedAt ?? new Date()
          }
        },
        txOpts
      );
      return;
    }

    await this.model.updateOne(
      {
        _id: appOid,
        teamId: teamOid,
        deleteTime: null
      },
      {
        $set: { isPinned: false },
        $unset: { pinnedAt: '' }
      },
      txOpts
    );
  }

  async setFavouriteFlagByIds({
    teamId,
    appIds,
    favourite,
    tx
  }: {
    teamId: string;
    appIds: readonly string[];
    favourite: true | null;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const appOids = this.validUniqueOids(appIds);
    if (teamOid === null || appOids.length === 0) {
      return 0;
    }

    const update =
      favourite === true ? { $set: { favourite: true } } : { $unset: { favourite: 1 } };
    let modified = 0;
    for (const chunk of this.chunkBatch(appOids)) {
      const result = await this.model.updateMany(
        {
          teamId: teamOid,
          _id: buildEqOrInFilter(chunk)
        },
        update,
        txOpts
      );
      modified += result.modifiedCount;
    }
    return modified;
  }

  async syncQuickFlags({
    teamId,
    removeIds,
    addIds,
    tx
  }: {
    teamId: string;
    removeIds: readonly string[];
    addIds: readonly string[];
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return;
    }

    const removeOids = this.validUniqueOids(removeIds);
    const addOids = this.validUniqueOids(addIds);
    const operations: AnyBulkWriteOperation<AppMongoDoc>[] = [];
    if (removeOids.length > 0) {
      operations.push({
        updateMany: {
          filter: { teamId: teamOid, _id: buildEqOrInFilter(removeOids) },
          update: { $set: { quick: false } }
        }
      });
    }
    if (addOids.length > 0) {
      operations.push({
        updateMany: {
          filter: { teamId: teamOid, _id: buildEqOrInFilter(addOids) },
          update: { $set: { quick: true } }
        }
      });
    }
    if (operations.length > 0) {
      await this.model.bulkWrite(operations, txOpts);
    }
  }

  async transferOwnerAndBreakInheritById({
    id,
    teamId,
    fromTmbId,
    toTmbId,
    tx
  }: {
    id: string;
    teamId: string;
    fromTmbId: string;
    toTmbId: string;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const oid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const fromTmbOid = this.tryOid(fromTmbId);
    const toTmbOid = this.tryOid(toTmbId);
    if (oid === null || teamOid === null || fromTmbOid === null || toTmbOid === null) {
      return false;
    }

    const result = await this.model.updateOne(
      {
        _id: oid,
        teamId: teamOid,
        tmbId: fromTmbOid
      },
      {
        $set: {
          tmbId: toTmbOid,
          inheritPermission: false
        }
      },
      txOpts
    );
    return result.matchedCount === 1;
  }

  async transferOwnerByIds({
    teamId,
    fromTmbId,
    toTmbId,
    appIds,
    tx
  }: {
    teamId: string;
    fromTmbId: string;
    toTmbId: string;
    appIds?: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const fromTmbOid = this.tryOid(fromTmbId);
    const toTmbOid = this.tryOid(toTmbId);
    if (teamOid === null || fromTmbOid === null || toTmbOid === null) {
      return 0;
    }

    if (appIds === undefined) {
      const result = await this.model.updateMany(
        { teamId: teamOid, tmbId: fromTmbOid },
        { $set: { tmbId: toTmbOid } },
        txOpts
      );
      return result.modifiedCount;
    }

    const appOids = this.validUniqueOids(appIds);
    if (appOids.length === 0) {
      return 0;
    }
    let modified = 0;
    for (const chunk of this.chunkBatch(appOids)) {
      const result = await this.model.updateMany(
        {
          teamId: teamOid,
          _id: buildEqOrInFilter(chunk),
          tmbId: fromTmbOid
        },
        { $set: { tmbId: toTmbOid } },
        txOpts
      );
      modified += result.modifiedCount;
    }
    return modified;
  }

  async markDeleted({
    teamId,
    appIds,
    deleteTime,
    tx
  }: {
    teamId: string;
    appIds?: readonly string[];
    deleteTime: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    if (appIds === undefined) {
      const result = await this.model.updateMany(
        { teamId: teamOid },
        { $set: { deleteTime } },
        txOpts
      );
      return result.modifiedCount;
    }

    const appOids = this.validUniqueOids(appIds);
    if (appOids.length === 0) {
      return 0;
    }
    let modified = 0;
    for (const chunk of this.chunkBatch(appOids)) {
      const result = await this.model.updateMany(
        {
          _id: buildEqOrInFilter(chunk),
          teamId: teamOid
        },
        { $set: { deleteTime } },
        txOpts
      );
      modified += result.modifiedCount;
    }
    return modified;
  }

  async deleteById({ id, tx }: { id: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const oid = this.tryOid(id);
    if (oid === null) {
      return false;
    }
    const result = await this.model.deleteOne({ _id: oid }, txOpts);
    return result.deletedCount === 1;
  }
}
