import { sql, type Kysely, type SelectQueryBuilder, type SqlBool } from 'kysely';
import type z from 'zod';
import {
  createEntityId,
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  type AppListSortEnum,
  AppTypeEnum,
  AppTypeList,
  getAppListSortSpec
} from '@fastgpt/global/core/app/constants';
import type { AppModelIssue } from '@fastgpt/global/core/ai/model/issue';
import {
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  escapeOceanBaseLikePattern,
  hashOceanBaseUtf8Sha256,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  parseOceanBaseTinyIntBoolean,
  sqlLikeWithEscape,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset, resolveEntityIdScope } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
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
import {
  AppAncestorTableName,
  AppModelIssueTableName,
  AppTableName,
  type AppDatabase,
  type AppSelectableRow
} from './table';

const PUBLISHED_MODEL_APP_TYPES: readonly AppTypeEnum[] = [
  ...AppTypeList,
  AppTypeEnum.workflowTool
];
const APP_FIELD_SET = new Set<string>(AppFieldNames);
const LARGE_IN_BUDGET_THRESHOLD = 1_200;
const LARGE_IN_CHUNK_SIZE = 400;
const DELETION_ROOT_BATCH_SIZE = 100;
// app_ancestors / app_model_issues 每行 5 列：按单条 INSERT ≤ 1,500 参数控批。
const APP_SUBTABLE_INSERT_CHUNK_SIZE = 300;

const APP_FULL_COLUMNS = [
  '_id',
  'parent_id',
  'ancestor_ids',
  'team_id',
  'tmb_id',
  'name',
  'type',
  'version',
  'avatar',
  'intro',
  'intro_is_null',
  'template_id',
  'update_time',
  'update_time_is_null',
  'create_time',
  'modules_json',
  'edges_json',
  'chat_config_json',
  'resource_refs_json',
  'plugin_data_json',
  'scheduled_trigger_config_json',
  'scheduled_trigger_next_time',
  'published_version_id',
  'inherit_permission',
  'favourite',
  'quick',
  'is_pinned',
  'pinned_at',
  'default_permission',
  'inited',
  'delete_time'
] as const;

const BASE_LIST_ITEM_COLUMNS = [
  '_id',
  'parent_id',
  'avatar',
  'type',
  'name',
  'intro',
  'intro_is_null',
  'tmb_id',
  'create_time',
  'update_time',
  'update_time_is_null',
  'plugin_data_json',
  'inherit_permission',
  'published_version_id'
] as const;

const PINNED_LIST_ITEM_COLUMNS = [...BASE_LIST_ITEM_COLUMNS, 'is_pinned', 'pinned_at'] as const;

const PUBLISHED_LOOKUP_SUMMARY_COLUMNS = [
  '_id',
  'parent_id',
  'avatar',
  'type',
  'name',
  'intro',
  'intro_is_null',
  'tmb_id',
  'update_time',
  'update_time_is_null',
  'inherit_permission',
  'published_version_id'
] as const;

const MODEL_ISSUE_CANDIDATE_COLUMNS = [
  ...PUBLISHED_LOOKUP_SUMMARY_COLUMNS,
  'model_issues_json'
] as const;

const MODEL_ISSUE_SCAN_COLUMNS = [
  '_id',
  'team_id',
  'published_version_id',
  'update_time',
  'update_time_is_null',
  'model_issues_json'
] as const;

const SCHEDULED_TRIGGER_DUE_COLUMNS = [
  '_id',
  'scheduled_trigger_config_json',
  'scheduled_trigger_next_time',
  'name',
  'team_id',
  'tmb_id',
  'published_version_id'
] as const;

const ADMIN_SEARCH_COLUMNS = [
  '_id',
  'name',
  'intro',
  'intro_is_null',
  'tmb_id',
  'team_id'
] as const;
const WORKFLOW_TOOL_SUMMARY_COLUMNS = [
  '_id',
  'name',
  'intro',
  'intro_is_null',
  'tmb_id',
  'type',
  'parent_id',
  'inherit_permission'
] as const;
const FOLDER_SCOPE_COLUMNS = ['_id', 'parent_id', 'type', 'ancestor_ids'] as const;
const FOLDER_STRUCTURE_COLUMNS = ['_id', 'parent_id', 'type'] as const;
const FOLDER_PATH_COLUMNS = ['_id', 'parent_id', 'name'] as const;
const PARENT_LINK_COLUMNS = ['_id', 'parent_id'] as const;
const TREE_NODE_COLUMNS = ['_id', 'parent_id', 'inherit_permission'] as const;
const BASIC_INFO_COLUMNS = ['_id', 'name', 'avatar'] as const;
const FAVOURITE_SUMMARY_COLUMNS = ['_id', 'name', 'avatar', 'intro', 'intro_is_null'] as const;
const NAME_AND_DELETED_COLUMNS = ['_id', 'name', 'delete_time'] as const;
const AUDIT_SUMMARY_COLUMNS = ['_id', 'name', 'avatar', 'type', 'delete_time'] as const;
const TRANSFER_ITEM_COLUMNS = ['_id', 'name', 'type', 'delete_time'] as const;
const OWNER_REF_COLUMNS = ['_id', 'tmb_id'] as const;
const REFERENCE_SOURCE_NODE_COLUMNS = ['_id', 'type', 'delete_time'] as const;
const DELETE_NODE_COLUMNS = ['_id', 'type', 'avatar'] as const;
const PUBLISHED_META_COLUMNS = ['_id', 'name', 'avatar', 'type', 'published_version_id'] as const;
const PUBLISHED_LOCK_COLUMNS = [
  '_id',
  'published_version_id',
  'update_time',
  'update_time_is_null'
] as const;
const PUBLISHED_POINTER_COLUMNS = ['_id', 'published_version_id'] as const;
const MCP_SUMMARY_COLUMNS = [
  '_id',
  'name',
  'intro',
  'intro_is_null',
  'published_version_id'
] as const;
const LEGACY_MCP_CHILD_COLUMNS = ['_id', 'name', 'intro', 'intro_is_null', 'modules_json'] as const;

const APP_FIELD_TO_SQL_COLUMNS: Record<AppField, readonly (keyof AppSelectableRow)[]> = {
  _id: ['_id'],
  parentId: ['parent_id'],
  ancestorIds: ['ancestor_ids'],
  teamId: ['team_id'],
  tmbId: ['tmb_id'],
  type: ['type'],
  version: ['version'],
  name: ['name'],
  avatar: ['avatar'],
  intro: ['intro', 'intro_is_null'],
  templateId: ['template_id'],
  updateTime: ['update_time', 'update_time_is_null'],
  createTime: ['create_time'],
  modules: ['modules_json'],
  edges: ['edges_json'],
  chatConfig: ['chat_config_json'],
  resourceRefs: ['resource_refs_json'],
  pluginData: ['plugin_data_json'],
  scheduledTriggerConfig: ['scheduled_trigger_config_json'],
  scheduledTriggerNextTime: ['scheduled_trigger_next_time'],
  publishedVersionId: ['published_version_id'],
  inheritPermission: ['inherit_permission'],
  favourite: ['favourite'],
  quick: ['quick'],
  isPinned: ['is_pinned'],
  pinnedAt: ['pinned_at'],
  defaultPermission: ['default_permission'],
  inited: ['inited'],
  deleteTime: ['delete_time']
};

const mapIntroColumn = (intro: string | null, introIsNull: number): string | null | undefined => {
  if (intro !== null) {
    return intro;
  }
  return introIsNull === 1 ? null : undefined;
};

const mapUpdateTimeColumn = (
  updateTime: Date | null,
  updateTimeIsNull: number
): Date | null | undefined => {
  if (updateTime !== null) {
    return updateTime;
  }
  return updateTimeIsNull === 1 ? null : undefined;
};

const mapFullRow = (
  row: Omit<
    AppSelectableRow,
    | 'has_scheduled_trigger_config'
    | 'model_issues_json'
    | 'has_model_issues'
    | 'pin_rank'
    | 'pin_sort_time'
    | 'is_deleted'
  >
) => ({
  _id: row._id,
  parentId: row.parent_id,
  ancestorIds: parseOceanBaseJsonColumn(row.ancestor_ids),
  teamId: row.team_id,
  tmbId: row.tmb_id,
  name: row.name,
  type: row.type,
  version: row.version,
  avatar: row.avatar,
  intro: mapIntroColumn(row.intro, row.intro_is_null),
  templateId: row.template_id,
  updateTime: mapUpdateTimeColumn(row.update_time, row.update_time_is_null),
  createTime: row.create_time,
  modules: parseOceanBaseJsonColumn(row.modules_json),
  edges: parseOceanBaseJsonColumn(row.edges_json),
  chatConfig: parseOceanBaseJsonColumn(row.chat_config_json),
  resourceRefs: parseOceanBaseJsonColumn(row.resource_refs_json),
  pluginData: parseOceanBaseJsonColumn(row.plugin_data_json),
  scheduledTriggerConfig: parseOceanBaseJsonColumn(row.scheduled_trigger_config_json),
  scheduledTriggerNextTime: row.scheduled_trigger_next_time,
  publishedVersionId: row.published_version_id,
  inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission),
  favourite: parseOceanBaseTinyIntBoolean(row.favourite),
  quick: parseOceanBaseTinyIntBoolean(row.quick),
  isPinned: parseOceanBaseTinyIntBoolean(row.is_pinned),
  pinnedAt: row.pinned_at,
  defaultPermission: row.default_permission,
  inited: parseOceanBaseTinyIntBoolean(row.inited),
  deleteTime: row.delete_time
});

const mapListItemRow = (row: {
  _id: string;
  parent_id: string | null;
  avatar: string | null;
  type: string;
  name: string | null;
  intro: string | null;
  intro_is_null: number;
  tmb_id: string;
  create_time: Date | null;
  update_time: Date | null;
  update_time_is_null: number;
  plugin_data_json: unknown;
  inherit_permission: number | null;
  published_version_id: string | null;
  is_pinned?: number | null;
  pinned_at?: Date | null;
}) => ({
  _id: row._id,
  parentId: row.parent_id,
  avatar: row.avatar,
  type: row.type,
  name: row.name,
  intro: mapIntroColumn(row.intro, row.intro_is_null),
  tmbId: row.tmb_id,
  createTime: row.create_time,
  updateTime: mapUpdateTimeColumn(row.update_time, row.update_time_is_null),
  pluginData: parseOceanBaseJsonColumn(row.plugin_data_json),
  inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission),
  publishedVersionId: row.published_version_id,
  ...('is_pinned' in row ? { isPinned: parseOceanBaseTinyIntBoolean(row.is_pinned) } : {}),
  ...('pinned_at' in row ? { pinnedAt: row.pinned_at } : {})
});

const mapPublishedLookupRow = (row: {
  _id: string;
  parent_id: string | null;
  avatar: string | null;
  type: string;
  name: string | null;
  intro: string | null;
  intro_is_null: number;
  tmb_id: string;
  update_time: Date | null;
  update_time_is_null: number;
  inherit_permission: number | null;
  published_version_id: string | null;
}) => ({
  _id: row._id,
  parentId: row.parent_id,
  avatar: row.avatar,
  type: row.type,
  name: row.name,
  intro: mapIntroColumn(row.intro, row.intro_is_null),
  tmbId: row.tmb_id,
  updateTime: mapUpdateTimeColumn(row.update_time, row.update_time_is_null),
  inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission),
  publishedVersionId: row.published_version_id
});

const mapModelIssueScanRow = (row: {
  _id: string;
  team_id: string;
  published_version_id: string | null;
  update_time: Date | null;
  update_time_is_null: number;
  model_issues_json: unknown;
}) => ({
  _id: row._id,
  teamId: row.team_id,
  publishedVersionId: row.published_version_id,
  updateTime: mapUpdateTimeColumn(row.update_time, row.update_time_is_null),
  modelIssues: parseOceanBaseJsonColumn(row.model_issues_json)
});

const mapPartialRow = (
  row: Partial<AppSelectableRow> & { _id: string },
  selectedFields: readonly AppField[]
) => {
  const result: Record<string, unknown> = { _id: row._id };
  for (const field of selectedFields) {
    switch (field) {
      case '_id':
        break;
      case 'parentId':
        result.parentId = row.parent_id;
        break;
      case 'ancestorIds':
        result.ancestorIds = parseOceanBaseJsonColumn(row.ancestor_ids);
        break;
      case 'teamId':
        result.teamId = row.team_id;
        break;
      case 'tmbId':
        result.tmbId = row.tmb_id;
        break;
      case 'type':
        result.type = row.type;
        break;
      case 'version':
        result.version = row.version;
        break;
      case 'name':
        result.name = row.name;
        break;
      case 'avatar':
        result.avatar = row.avatar;
        break;
      case 'intro':
        result.intro = mapIntroColumn(row.intro ?? null, row.intro_is_null ?? 0);
        break;
      case 'templateId':
        result.templateId = row.template_id;
        break;
      case 'updateTime':
        result.updateTime = mapUpdateTimeColumn(
          row.update_time ?? null,
          row.update_time_is_null ?? 0
        );
        break;
      case 'createTime':
        result.createTime = row.create_time;
        break;
      case 'modules':
        result.modules = parseOceanBaseJsonColumn(row.modules_json);
        break;
      case 'edges':
        result.edges = parseOceanBaseJsonColumn(row.edges_json);
        break;
      case 'chatConfig':
        result.chatConfig = parseOceanBaseJsonColumn(row.chat_config_json);
        break;
      case 'resourceRefs':
        result.resourceRefs = parseOceanBaseJsonColumn(row.resource_refs_json);
        break;
      case 'pluginData':
        result.pluginData = parseOceanBaseJsonColumn(row.plugin_data_json);
        break;
      case 'scheduledTriggerConfig':
        result.scheduledTriggerConfig = parseOceanBaseJsonColumn(row.scheduled_trigger_config_json);
        break;
      case 'scheduledTriggerNextTime':
        result.scheduledTriggerNextTime = row.scheduled_trigger_next_time;
        break;
      case 'publishedVersionId':
        result.publishedVersionId = row.published_version_id;
        break;
      case 'inheritPermission':
        result.inheritPermission = parseOceanBaseTinyIntBoolean(row.inherit_permission);
        break;
      case 'favourite':
        result.favourite = parseOceanBaseTinyIntBoolean(row.favourite);
        break;
      case 'quick':
        result.quick = parseOceanBaseTinyIntBoolean(row.quick);
        break;
      case 'isPinned':
        result.isPinned = parseOceanBaseTinyIntBoolean(row.is_pinned);
        break;
      case 'pinnedAt':
        result.pinnedAt = row.pinned_at;
        break;
      case 'defaultPermission':
        result.defaultPermission = row.default_permission;
        break;
      case 'inited':
        result.inited = parseOceanBaseTinyIntBoolean(row.inited);
        break;
      case 'deleteTime':
        result.deleteTime = row.delete_time;
        break;
    }
  }
  return result;
};

const mergePluginDataNodeVersion = (rawPluginData: unknown, nodeVersion: string): string => {
  const parsed = parseOceanBaseJsonColumn(rawPluginData);
  if (isPlainRecord(parsed)) {
    return JSON.stringify({
      ...parsed,
      nodeVersion
    });
  }
  return JSON.stringify({ nodeVersion });
};

const areDatesEqual = (left: unknown, right: unknown): boolean => {
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() === right.getTime();
  }
  return Object.is(left, right);
};

/** 忽略 JSON 对象键序比较 `modelIssues`，避免 OceanBase JSON 规范化重排导致 CAS `modified` 误判。 */
const areModelIssueListsEqual = (
  prevRaw: unknown,
  nextIssues: readonly AppModelIssue[]
): boolean => {
  if (prevRaw === null || prevRaw === undefined) {
    return nextIssues.length === 0;
  }
  if (!Array.isArray(prevRaw) || prevRaw.length !== nextIssues.length) {
    return false;
  }
  for (let i = 0; i < nextIssues.length; i++) {
    const prev = prevRaw[i];
    const next = nextIssues[i];
    if (!isPlainRecord(prev)) {
      return false;
    }
    if (
      prev.modelId !== next.modelId ||
      prev.status !== next.status ||
      (prev.modelType ?? undefined) !== (next.modelType ?? undefined) ||
      Object.keys(prev).some((key) => key !== 'modelId' && key !== 'status' && key !== 'modelType')
    ) {
      return false;
    }
  }
  return true;
};

const compareNullableDates = (
  left: Date | null | undefined,
  right: Date | null | undefined,
  direction: 1 | -1
): number => {
  const leftMs = left instanceof Date ? left.getTime() : null;
  const rightMs = right instanceof Date ? right.getTime() : null;
  if (leftMs === rightMs) {
    return 0;
  }
  if (leftMs === null) {
    return direction === -1 ? 1 : -1;
  }
  if (rightMs === null) {
    return direction === -1 ? -1 : 1;
  }
  return leftMs < rightMs ? -direction : direction;
};

type NormalizedListFilter = {
  teamId: string;
  types?: readonly AppTypeEnum[];
  excludeHidden: boolean;
  tmbIds?: string[];
  scopedIds?: string[];
  excludeAppId?: string;
  parentScope?:
    | { kind: 'none' }
    | { kind: 'rootOnly' }
    | { kind: 'singleParent'; parentId: string }
    | { kind: 'parentIds'; parentIds: string[] }
    | { kind: 'rootOrParentIds'; parentIds: string[] };
  searchKey?: string;
};

/** App 领域仓储 OceanBase（4.3+ / SeekDB，Kysely + mysql2）策略实现。 */
export class OceanBaseAppRepository
  extends OceanBaseRepositoryBase<AppDatabase, typeof AppTableName, typeof AppReadSchema>
  implements AppRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AppTableName,
      readSchema: AppReadSchema,
      runtime
    });
  }

  private parseStrictRows<TSchema extends z.ZodTypeAny>(
    docs: readonly unknown[],
    schema: TSchema
  ): z.output<TSchema>[] {
    return docs.map((doc) => this.parseRow(doc, schema));
  }

  private parseOptionalId(value?: string): { valid: true; id?: string } | { valid: false } {
    if (value === undefined || value.length === 0) {
      return { valid: true };
    }
    const normalized = this.tryNormalizeId(value);
    if (normalized === null) {
      return { valid: false };
    }
    return { valid: true, id: normalized };
  }

  private normalizeListFilter(filter: AppListFilter): NormalizedListFilter | null {
    const teamId = this.tryNormalizeId(filter.teamId);
    if (teamId === null) {
      return null;
    }

    const types = filter.types !== undefined ? [...new Set(filter.types)] : undefined;
    if (types !== undefined && types.length === 0) {
      return null;
    }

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

    const mergedIds = (() => {
      if (normalizedAllowed !== undefined && normalizedAppIds !== undefined) {
        const allowedSet = new Set(normalizedAllowed);
        return normalizedAppIds.filter((id) => allowedSet.has(id));
      }
      return normalizedAllowed ?? normalizedAppIds;
    })();
    if (mergedIds !== undefined && mergedIds.length === 0) {
      return null;
    }

    const excludeAppId =
      filter.excludeAppId !== undefined && isValidEntityId(filter.excludeAppId)
        ? normalizeEntityId(filter.excludeAppId)
        : undefined;

    const scopedIds =
      mergedIds !== undefined && excludeAppId !== undefined
        ? mergedIds.filter((id) => id !== excludeAppId)
        : mergedIds;
    if (scopedIds !== undefined && scopedIds.length === 0) {
      return null;
    }

    const tmbIds = filter.tmbIds !== undefined ? toUniqueEntityIds(filter.tmbIds) : undefined;
    if (tmbIds !== undefined && tmbIds.length === 0) {
      return null;
    }

    let parentScope: NormalizedListFilter['parentScope'];
    if (filter.parentScope !== undefined) {
      switch (filter.parentScope.kind) {
        case 'none':
          parentScope = { kind: 'none' };
          break;
        case 'rootOnly':
          parentScope = { kind: 'rootOnly' };
          break;
        case 'singleParent': {
          const parentId = this.tryNormalizeId(filter.parentScope.parentId);
          if (parentId === null) {
            return null;
          }
          parentScope = { kind: 'singleParent', parentId };
          break;
        }
        case 'parentIds': {
          const parentIds = toUniqueEntityIds(filter.parentScope.parentIds);
          if (parentIds.length === 0) {
            return null;
          }
          parentScope = { kind: 'parentIds', parentIds };
          break;
        }
        case 'rootOrParentIds': {
          const parentIds = toUniqueEntityIds(filter.parentScope.parentIds);
          parentScope =
            parentIds.length === 0 ? { kind: 'rootOnly' } : { kind: 'rootOrParentIds', parentIds };
          break;
        }
      }
    }

    return {
      teamId,
      types,
      excludeHidden: Boolean(filter.excludeHidden),
      tmbIds,
      scopedIds,
      ...(scopedIds === undefined && excludeAppId !== undefined ? { excludeAppId } : {}),
      parentScope,
      searchKey:
        filter.searchKey !== undefined && filter.searchKey.length > 0 ? filter.searchKey : undefined
    };
  }

  private applyNormalizedListFilter<TO>(
    query: SelectQueryBuilder<AppDatabase, typeof AppTableName, TO>,
    normalized: NormalizedListFilter
  ): SelectQueryBuilder<AppDatabase, typeof AppTableName, TO> {
    let q = query.where('team_id', '=', normalized.teamId).where('delete_time', 'is', null);

    if (normalized.types !== undefined) {
      q =
        normalized.types.length === 1
          ? q.where('type', '=', normalized.types[0])
          : q.where('type', 'in', normalized.types);
    } else if (normalized.excludeHidden) {
      q = q.where('type', '!=', AppTypeEnum.hidden);
    }

    if (normalized.scopedIds !== undefined) {
      q =
        normalized.scopedIds.length === 1
          ? q.where('_id', '=', normalized.scopedIds[0])
          : q.where('_id', 'in', normalized.scopedIds);
    } else if (normalized.excludeAppId !== undefined) {
      q = q.where('_id', '!=', normalized.excludeAppId);
    }

    if (normalized.tmbIds !== undefined) {
      q =
        normalized.tmbIds.length === 1
          ? q.where('tmb_id', '=', normalized.tmbIds[0])
          : q.where('tmb_id', 'in', normalized.tmbIds);
    }

    if (normalized.parentScope !== undefined) {
      switch (normalized.parentScope.kind) {
        case 'none':
          break;
        case 'rootOnly':
          q = q.where('parent_id', 'is', null);
          break;
        case 'singleParent':
          q = q.where('parent_id', '=', normalized.parentScope.parentId);
          break;
        case 'parentIds':
          q =
            normalized.parentScope.parentIds.length === 1
              ? q.where('parent_id', '=', normalized.parentScope.parentIds[0])
              : q.where('parent_id', 'in', normalized.parentScope.parentIds);
          break;
        case 'rootOrParentIds': {
          const parentIds = normalized.parentScope.parentIds;
          q = q.where((eb) =>
            eb.or([
              eb('parent_id', 'is', null),
              parentIds.length === 1
                ? eb('parent_id', '=', parentIds[0])
                : eb('parent_id', 'in', parentIds)
            ])
          );
          break;
        }
      }
    }

    if (normalized.searchKey !== undefined) {
      const pattern = `%${escapeOceanBaseLikePattern(normalized.searchKey.toLowerCase())}%`;
      q = q.where((eb) =>
        eb.or([
          sqlLikeWithEscape(sql`LOWER(${sql.ref('name')})`, pattern),
          sqlLikeWithEscape(sql`LOWER(${sql.ref('intro')})`, pattern)
        ])
      );
    }

    return q;
  }

  private applyListSort<TO>(
    query: SelectQueryBuilder<AppDatabase, typeof AppTableName, TO>,
    sort: AppListSortEnum | undefined,
    pinnedFirst: boolean
  ): SelectQueryBuilder<AppDatabase, typeof AppTableName, TO> {
    let q = query;
    if (pinnedFirst) {
      // 走生成列 pin_rank / pin_sort_time + fg_app_team_pin_sort_id，消除 ORDER BY CASE WHEN 额外排序。
      q = q.orderBy('pin_rank', 'desc');
      if (sort === undefined) {
        return q.orderBy('pin_sort_time', 'desc').orderBy('_id', 'desc');
      }
    }

    const [field, direction] = getAppListSortSpec(sort);
    const column = field === 'createTime' ? 'create_time' : 'update_time';
    return q.orderBy(column, direction === 1 ? 'asc' : 'desc').orderBy('_id', 'desc');
  }

  private totalListFilterParams(normalized: NormalizedListFilter): number {
    const parentCount = (() => {
      switch (normalized.parentScope?.kind) {
        case 'singleParent':
          return 1;
        case 'parentIds':
        case 'rootOrParentIds':
          return normalized.parentScope.parentIds.length;
        default:
          return 0;
      }
    })();
    return (
      1 +
      (normalized.types?.length ?? (normalized.excludeHidden ? 1 : 0)) +
      (normalized.scopedIds?.length ?? (normalized.excludeAppId !== undefined ? 1 : 0)) +
      (normalized.tmbIds?.length ?? 0) +
      parentCount +
      (normalized.searchKey !== undefined ? 2 : 0)
    );
  }

  /** 当 `allowedIds`/`appIds`/`tmbIds`/`parentIds` 总绑定参数超预算时按最大维度分片扫描，避免触发 SeekDB 占位符上限/OOM。 */
  private async fetchListRowsChunked<
    TRow extends { _id: string; tmb_id: string; parent_id: string | null }
  >({
    normalized,
    fetchChunk
  }: {
    normalized: NormalizedListFilter;
    fetchChunk: (chunkFilter: NormalizedListFilter) => Promise<TRow[]>;
  }): Promise<TRow[]> {
    const scopedIdSet = normalized.scopedIds ? new Set(normalized.scopedIds) : undefined;
    const tmbIdSet = normalized.tmbIds ? new Set(normalized.tmbIds) : undefined;
    const parentIdSet =
      normalized.parentScope?.kind === 'parentIds' ||
      normalized.parentScope?.kind === 'rootOrParentIds'
        ? new Set(normalized.parentScope.parentIds)
        : undefined;

    const baseFilter: NormalizedListFilter = {
      ...normalized,
      scopedIds: undefined,
      tmbIds: undefined,
      parentScope:
        normalized.parentScope?.kind === 'parentIds' ||
        normalized.parentScope?.kind === 'rootOrParentIds'
          ? { kind: 'none' }
          : normalized.parentScope
    };

    const byId = new Map<string, TRow>();

    const matchesRemainingSets = (row: TRow): boolean => {
      if (scopedIdSet && !scopedIdSet.has(row._id)) return false;
      if (tmbIdSet && !tmbIdSet.has(row.tmb_id)) return false;
      if (parentIdSet) {
        if (normalized.parentScope?.kind === 'rootOrParentIds') {
          if (row.parent_id !== null && !parentIdSet.has(row.parent_id)) return false;
        } else if (row.parent_id === null || !parentIdSet.has(row.parent_id)) {
          return false;
        }
      }
      return true;
    };

    const chunkTarget: 'scoped' | 'tmb' | 'parent' = (() => {
      const s = normalized.scopedIds?.length ?? 0;
      const t = normalized.tmbIds?.length ?? 0;
      const p = parentIdSet?.size ?? 0;
      if (s >= t && s >= p) return 'scoped';
      if (t >= p) return 'tmb';
      return 'parent';
    })();

    const fixedParams =
      1 +
      (baseFilter.types?.length ?? (baseFilter.excludeHidden ? 1 : 0)) +
      (baseFilter.excludeAppId !== undefined ? 1 : 0) +
      (baseFilter.parentScope?.kind === 'singleParent' ? 1 : 0) +
      (baseFilter.searchKey !== undefined ? 2 : 0);
    const dynamicChunkSize = Math.max(
      1,
      Math.min(LARGE_IN_CHUNK_SIZE, DEFAULT_OCEANBASE_MAX_BIND_PARAMS - fixedParams)
    );

    const chunks: Array<() => NormalizedListFilter> = (() => {
      if (chunkTarget === 'scoped' && normalized.scopedIds) {
        return this.chunkBatch(normalized.scopedIds, dynamicChunkSize).map((chunk) => () => ({
          ...baseFilter,
          scopedIds: chunk
        }));
      }
      if (chunkTarget === 'tmb' && normalized.tmbIds) {
        return this.chunkBatch(normalized.tmbIds, dynamicChunkSize).map((chunk) => () => ({
          ...baseFilter,
          tmbIds: chunk
        }));
      }
      const parentIds =
        normalized.parentScope?.kind === 'parentIds' ||
        normalized.parentScope?.kind === 'rootOrParentIds'
          ? normalized.parentScope.parentIds
          : [];
      return this.chunkBatch(parentIds, dynamicChunkSize).map((chunk) => () => ({
        ...baseFilter,
        parentScope:
          normalized.parentScope?.kind === 'rootOrParentIds'
            ? { kind: 'rootOrParentIds', parentIds: chunk }
            : { kind: 'parentIds', parentIds: chunk }
      }));
    })();

    for (const makeFilter of chunks) {
      const rows = await fetchChunk(makeFilter());
      for (const row of rows) {
        if (matchesRemainingSets(row) && !byId.has(row._id)) {
          byId.set(row._id, row);
        }
      }
    }

    return [...byId.values()];
  }

  private sortListRowsInMemory<
    TRow extends {
      _id: string;
      is_pinned?: number | null;
      pinned_at?: Date | null;
      update_time: Date | null;
      create_time: Date | null;
    }
  >(rows: TRow[], sort: AppListSortEnum | undefined, pinnedFirst: boolean): TRow[] {
    const [field, direction] = getAppListSortSpec(sort);
    return [...rows].sort((left, right) => {
      if (pinnedFirst) {
        const leftPin = left.is_pinned === 1 ? 1 : 0;
        const rightPin = right.is_pinned === 1 ? 1 : 0;
        if (leftPin !== rightPin) {
          return rightPin - leftPin;
        }
        if (sort === undefined) {
          const leftSortTime = leftPin === 1 ? left.pinned_at : left.update_time;
          const rightSortTime = rightPin === 1 ? right.pinned_at : right.update_time;
          const cmp = compareNullableDates(leftSortTime, rightSortTime, -1);
          if (cmp !== 0) {
            return cmp;
          }
          return compareOceanBaseUtf8(right._id, left._id);
        }
      }
      const leftDate = field === 'createTime' ? left.create_time : left.update_time;
      const rightDate = field === 'createTime' ? right.create_time : right.update_time;
      const cmp = compareNullableDates(leftDate, rightDate, direction);
      if (cmp !== 0) {
        return cmp;
      }
      return compareOceanBaseUtf8(right._id, left._id);
    });
  }

  private async replaceAncestorRows({
    executor,
    appId,
    teamId,
    type,
    ancestorIds,
    activeTx
  }: {
    executor: Kysely<AppDatabase>;
    appId: string;
    teamId: string;
    type: string;
    ancestorIds: readonly string[];
    activeTx: DbSession;
  }): Promise<void> {
    await executor.deleteFrom(AppAncestorTableName).where('app_id', '=', appId).execute();
    const uniqueAncestors = toUniqueEntityIds(ancestorIds);
    if (uniqueAncestors.length === 0) {
      return;
    }
    await this.insertChunked({
      table: AppAncestorTableName,
      chunkSize: APP_SUBTABLE_INSERT_CHUNK_SIZE,
      rows: uniqueAncestors.map((ancestorId, depth) => ({
        app_id: appId,
        team_id: teamId,
        type,
        ancestor_id: ancestorId,
        depth
      })),
      tx: activeTx
    });
  }

  private async replaceModelIssueRows({
    executor,
    appId,
    modelIssues,
    activeTx
  }: {
    executor: Kysely<AppDatabase>;
    appId: string;
    modelIssues: ReadonlyArray<{ modelId: string; status: string; modelType?: string }>;
    activeTx: DbSession;
  }): Promise<void> {
    await executor.deleteFrom(AppModelIssueTableName).where('app_id', '=', appId).execute();
    if (modelIssues.length === 0) {
      return;
    }
    await this.insertChunked({
      table: AppModelIssueTableName,
      chunkSize: APP_SUBTABLE_INSERT_CHUNK_SIZE,
      rows: modelIssues.map((issue, seq) => ({
        app_id: appId,
        seq,
        model_id: issue.modelId,
        status: issue.status,
        model_type: issue.modelType ?? null
      })),
      tx: activeTx
    });
  }

  iterateDeletionRoots(): AsyncGenerator<{ _id: string; teamId: string }> {
    const executor = this.readDb();
    return (async function* (self: OceanBaseAppRepository) {
      let lastId: string | undefined;
      while (true) {
        // 拆成覆盖索引游标扫 + 主键批量核验父行软删状态，避免 SeekDB 对 NOT EXISTS 编译为双侧全扫 ANTI JOIN。
        let query = executor
          .selectFrom(AppTableName)
          .select(['_id', 'team_id', 'parent_id'])
          .where('is_deleted', '=', 1)
          .orderBy('_id', 'asc')
          .limit(DELETION_ROOT_BATCH_SIZE);
        if (lastId !== undefined) {
          query = query.where('_id', '>', lastId);
        }
        const rows = await query.execute();
        if (rows.length === 0) {
          break;
        }
        const uniqueParentIds = toUniqueEntityIds(
          rows
            .map((row) => row.parent_id)
            .filter((parentId): parentId is string => parentId !== null)
        );
        const deletedParentKeys = new Set<string>();
        if (uniqueParentIds.length > 0) {
          const deletedParents = await executor
            .selectFrom(AppTableName)
            .select(['_id', 'team_id'])
            .where('_id', 'in', uniqueParentIds)
            .where('is_deleted', '=', 1)
            .execute();
          for (const parent of deletedParents) {
            deletedParentKeys.add(`${parent.team_id}:${parent._id}`);
          }
        }
        for (const row of rows) {
          if (row.parent_id !== null && deletedParentKeys.has(`${row.team_id}:${row.parent_id}`)) {
            continue;
          }
          const normalizedId = self.tryNormalizeId(row._id);
          const normalizedTeamId = self.tryNormalizeId(row.team_id);
          if (normalizedId !== null && normalizedTeamId !== null) {
            yield { _id: normalizedId, teamId: normalizedTeamId };
          }
        }
        lastId = rows[rows.length - 1]?._id;
        if (rows.length < DELETION_ROOT_BATCH_SIZE || lastId === undefined) {
          break;
        }
      }
    })(this);
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<AppDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select(APP_FULL_COLUMNS)
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(row ? mapFullRow(row) : null);
  }

  async findActiveById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<AppDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    let query = executor
      .selectFrom(AppTableName)
      .select(APP_FULL_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null);
    if (teamId !== undefined) {
      const normalizedTeamId = this.tryNormalizeId(teamId);
      if (normalizedTeamId === null) {
        return null;
      }
      query = query.where('team_id', '=', normalizedTeamId);
    }
    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(row ? mapFullRow(row) : null);
  }

  async findActivePublishedMetaById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<AppPublishedMetaDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select(PUBLISHED_META_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(
      row
        ? {
            _id: row._id,
            name: row.name,
            avatar: row.avatar,
            type: row.type,
            publishedVersionId: row.published_version_id
          }
        : null,
      AppPublishedMetaReadSchema
    );
  }

  async findActivePublishedLockById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<AppPublishedLockDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select(PUBLISHED_LOCK_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(
      row
        ? {
            _id: row._id,
            publishedVersionId: row.published_version_id,
            updateTime: mapUpdateTimeColumn(row.update_time, row.update_time_is_null)
          }
        : null,
      AppPublishedLockReadSchema
    );
  }

  async findTypeById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<AppTypeEnum | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select(['_id', 'type'])
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();
    const parsed = this.parseNullable(row, AppTypeReadSchema);
    return parsed?.type ?? null;
  }

  async findNameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select(['_id', 'name'])
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();
    const parsed = this.parseNullable(row, AppNameReadSchema);
    return parsed?.name ?? null;
  }

  async findTmbIdById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select(['_id', 'tmb_id'])
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();
    const parsed = this.parseNullable(
      row ? { _id: row._id, tmbId: row.tmb_id } : null,
      AppTmbIdReadSchema
    );
    return parsed?.tmbId ?? null;
  }

  async findActiveTeamScopeById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<AppTeamScopeDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select(['_id', 'team_id'])
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(
      row ? { _id: row._id, teamId: row.team_id } : null,
      AppTeamScopeReadSchema
    );
  }

  async existsDeletedById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select('_id')
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is not', null)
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
      .selectFrom(AppTableName)
      .select('_id')
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  async findHiddenIdByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select('_id')
      .where('team_id', '=', normalizedTeamId)
      .where('type', '=', AppTypeEnum.hidden)
      .limit(1)
      .executeTakeFirst();
    const parsed = this.parseNullable(row, AppIdReadSchema);
    return parsed?._id ?? null;
  }

  async findPublishedPointerById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<AppPublishedPointerDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select(PUBLISHED_POINTER_COLUMNS)
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(
      row ? { _id: row._id, publishedVersionId: row.published_version_id } : null,
      AppPublishedPointerReadSchema
    );
  }

  async findActivePublishedVersionId({
    teamId,
    appId,
    tx,
    useReadReplica
  }: { teamId: string; appId: string } & DbReadOptions): Promise<string | undefined> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedTeamId === null || normalizedAppId === null) {
      return undefined;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select('published_version_id')
      .where('_id', '=', normalizedAppId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .where('published_version_id', 'is not', null)
      .limit(1)
      .executeTakeFirst();
    if (row === undefined) {
      return undefined;
    }
    return AppPublishedPointerReadSchema.partial().parse({
      publishedVersionId: row.published_version_id
    }).publishedVersionId;
  }

  async findFavouriteSummaryById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<AppFavouriteSummaryDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select(FAVOURITE_SUMMARY_COLUMNS)
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(
      row
        ? {
            _id: row._id,
            name: row.name,
            avatar: row.avatar,
            intro: mapIntroColumn(row.intro, row.intro_is_null)
          }
        : null,
      AppFavouriteSummaryReadSchema
    );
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select(PARENT_LINK_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(
      row ? { _id: row._id, parentId: row.parent_id } : null,
      AppParentLinkReadSchema
    );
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    let query = executor
      .selectFrom(AppTableName)
      .select(FOLDER_STRUCTURE_COLUMNS)
      .where('_id', '=', normalizedId);
    if (teamId !== undefined) {
      const normalizedTeamId = this.tryNormalizeId(teamId);
      if (normalizedTeamId === null) {
        return null;
      }
      query = query.where('team_id', '=', normalizedTeamId);
    }
    if (activeOnly) {
      query = query.where('delete_time', 'is', null);
    }
    if (folderTypes !== undefined) {
      if (folderTypes.length === 0) {
        return null;
      }
      query =
        folderTypes.length === 1
          ? query.where('type', '=', folderTypes[0])
          : query.where('type', 'in', folderTypes);
    }
    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(
      row ? { _id: row._id, parentId: row.parent_id, type: row.type } : null,
      AppFolderStructureNodeReadSchema
    );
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }
    let query = executor
      .selectFrom(AppTableName)
      .select(PARENT_LINK_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId);
    if (type !== undefined) {
      query = query.where('type', '=', type);
    }
    if (activeOnly) {
      query = query.where('delete_time', 'is', null);
    }
    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(
      row ? { _id: row._id, parentId: row.parent_id } : null,
      AppParentLinkReadSchema
    );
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select(FOLDER_PATH_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .where('type', '=', type)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(
      row ? { _id: row._id, parentId: row.parent_id, name: row.name } : null,
      AppFolderPathNodeReadSchema
    );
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null || types.length === 0) {
      return null;
    }
    let query = executor
      .selectFrom(AppTableName)
      .select(FOLDER_SCOPE_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null);
    query =
      types.length === 1 ? query.where('type', '=', types[0]) : query.where('type', 'in', types);
    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(
      row
        ? {
            _id: row._id,
            parentId: row.parent_id,
            type: row.type,
            ancestorIds: parseOceanBaseJsonColumn(row.ancestor_ids)
          }
        : null,
      AppFolderScopeNodeReadSchema
    );
  }

  async findAuditSummaryById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<AppAuditSummaryDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const row = await executor
      .selectFrom(AppTableName)
      .select(AUDIT_SUMMARY_COLUMNS)
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(
      row
        ? {
            _id: row._id,
            name: row.name,
            avatar: row.avatar,
            type: row.type,
            deleteTime: row.delete_time
          }
        : null,
      AppAuditSummaryReadSchema
    );
  }

  async listDirectTreeChildren({
    teamId,
    parentIds,
    tx,
    useReadReplica
  }: { teamId: string; parentIds: readonly string[] } & DbReadOptions): Promise<AppTreeNodeDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueParentIds = toUniqueEntityIds(parentIds);
    if (normalizedTeamId === null || uniqueParentIds.length === 0) {
      return [];
    }

    const results: AppTreeNodeDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueParentIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppTableName)
        .select(TREE_NODE_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('parent_id', 'in', chunk)
        .execute();
      for (const parsed of this.parseStrictRows(
        rows.map((row) => ({
          _id: row._id,
          parentId: row.parent_id,
          inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission)
        })),
        AppTreeNodeReadSchema
      )) {
        results.push(parsed);
      }
    }
    return results;
  }

  async listFolderStructureChildren({
    teamId,
    parentId,
    tx,
    useReadReplica
  }: { teamId: string; parentId: string } & DbReadOptions): Promise<AppFolderStructureNodeDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedParentId = this.tryNormalizeId(parentId);
    if (normalizedTeamId === null || normalizedParentId === null) {
      return [];
    }
    const rows = await executor
      .selectFrom(AppTableName)
      .select(FOLDER_STRUCTURE_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('parent_id', '=', normalizedParentId)
      .execute();
    return this.parseStrictRows(
      rows.map((row) => ({ _id: row._id, parentId: row.parent_id, type: row.type })),
      AppFolderStructureNodeReadSchema
    );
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueParentIds = toUniqueEntityIds(parentIds);
    if (normalizedTeamId === null || uniqueParentIds.length === 0) {
      return [];
    }

    const results: AppParentLinkDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueParentIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppTableName)
        .select(PARENT_LINK_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('type', '=', type)
        .where('parent_id', 'in', chunk)
        .execute();
      for (const parsed of this.parseStrictRows(
        rows.map((row) => ({ _id: row._id, parentId: row.parent_id })),
        AppParentLinkReadSchema
      )) {
        results.push(parsed);
      }
    }
    return results;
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || types.length === 0) {
      return [];
    }

    const mapRow = (row: {
      _id: string;
      parent_id: string | null;
      type: string;
      ancestor_ids: unknown;
    }) => ({
      _id: row._id,
      parentId: row.parent_id,
      type: row.type,
      ancestorIds: parseOceanBaseJsonColumn(row.ancestor_ids)
    });

    if (ids !== undefined) {
      const uniqueIds = toUniqueEntityIds(ids);
      if (uniqueIds.length === 0) {
        return [];
      }
      const results: AppFolderScopeNodeDTO[] = [];
      for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        let query = executor
          .selectFrom(AppTableName)
          .select(FOLDER_SCOPE_COLUMNS)
          .where('_id', 'in', chunk)
          .where('team_id', '=', normalizedTeamId)
          .where('delete_time', 'is', null);
        query =
          types.length === 1
            ? query.where('type', '=', types[0])
            : query.where('type', 'in', types);
        const rows = await query.execute();
        for (const parsed of this.parseStrictRows(rows.map(mapRow), AppFolderScopeNodeReadSchema)) {
          results.push(parsed);
        }
      }
      return results;
    }

    let query = executor
      .selectFrom(AppTableName)
      .select(FOLDER_SCOPE_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null);
    query =
      types.length === 1 ? query.where('type', '=', types[0]) : query.where('type', 'in', types);
    const rows = await query.execute();
    return this.parseStrictRows(rows.map(mapRow), AppFolderScopeNodeReadSchema);
  }

  async listDescendantFolderIdsByAncestor({
    teamId,
    type,
    ancestorId,
    tx,
    useReadReplica
  }: { teamId: string; type: AppTypeEnum; ancestorId: string } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAncestorId = this.tryNormalizeId(ancestorId);
    if (normalizedTeamId === null || normalizedAncestorId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(AppAncestorTableName)
      .innerJoin(AppTableName, `${AppTableName}._id`, `${AppAncestorTableName}.app_id`)
      .select(`${AppTableName}._id`)
      .where(`${AppAncestorTableName}.team_id`, '=', normalizedTeamId)
      .where(`${AppAncestorTableName}.type`, '=', type)
      .where(`${AppAncestorTableName}.ancestor_id`, '=', normalizedAncestorId)
      .where(`${AppTableName}.team_id`, '=', normalizedTeamId)
      .where(`${AppTableName}.type`, '=', type)
      .where(`${AppTableName}.delete_time`, 'is', null)
      .execute();

    return this.parseStrictRows(rows, AppIdReadSchema).map((row) => row._id);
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueParentIds = toUniqueEntityIds(parentIds);
    if (normalizedTeamId === null || uniqueParentIds.length === 0) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(uniqueParentIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppTableName)
        .select('_id')
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .where('type', '=', type)
        .where('parent_id', 'in', chunk)
        .execute();
      for (const parsed of this.parseStrictRows(rows, AppIdReadSchema)) {
        results.push(parsed._id);
      }
    }
    return results;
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    const uniqueParentIds = toUniqueEntityIds(parentIds);
    if (normalizedTeamId === null || uniqueIds.length === 0 || uniqueParentIds.length === 0) {
      return false;
    }

    for (const idChunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      for (const parentChunk of this.chunkBatch(
        uniqueParentIds,
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
      )) {
        const row = await executor
          .selectFrom(AppTableName)
          .select('_id')
          .where('team_id', '=', normalizedTeamId)
          .where('delete_time', 'is', null)
          .where('_id', 'in', idChunk)
          .where('parent_id', 'in', parentChunk)
          .limit(1)
          .executeTakeFirst();
        if (row !== undefined) {
          return true;
        }
      }
    }
    return false;
  }

  async findSubtreeNodeById<TView extends AppSubtreeNodeView>({
    id,
    view,
    tx,
    useReadReplica
  }: { id: string; view: TView } & DbReadOptions): Promise<AppSubtreeNodeViewMap[TView] | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    switch (view) {
      case 'owner': {
        const row = await executor
          .selectFrom(AppTableName)
          .select(OWNER_REF_COLUMNS)
          .where('_id', '=', normalizedId)
          .limit(1)
          .executeTakeFirst();
        return this.parseNullable(
          row ? { _id: row._id, tmbId: row.tmb_id } : null,
          AppOwnerRefReadSchema
        ) as AppSubtreeNodeViewMap[TView] | null;
      }
      case 'referenceSource': {
        const row = await executor
          .selectFrom(AppTableName)
          .select(REFERENCE_SOURCE_NODE_COLUMNS)
          .where('_id', '=', normalizedId)
          .limit(1)
          .executeTakeFirst();
        return this.parseNullable(
          row ? { _id: row._id, type: row.type, deleteTime: row.delete_time } : null,
          AppReferenceSourceNodeReadSchema
        ) as AppSubtreeNodeViewMap[TView] | null;
      }
      case 'deleteCleanup': {
        const row = await executor
          .selectFrom(AppTableName)
          .select(DELETE_NODE_COLUMNS)
          .where('_id', '=', normalizedId)
          .limit(1)
          .executeTakeFirst();
        return this.parseNullable(
          row ? { _id: row._id, type: row.type, avatar: row.avatar } : null,
          AppDeleteNodeReadSchema
        ) as AppSubtreeNodeViewMap[TView] | null;
      }
    }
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedParentId = this.tryNormalizeId(parentId);
    if (normalizedTeamId === null || normalizedParentId === null) {
      return [];
    }
    switch (view) {
      case 'owner': {
        const rows = await executor
          .selectFrom(AppTableName)
          .select(OWNER_REF_COLUMNS)
          .where('team_id', '=', normalizedTeamId)
          .where('parent_id', '=', normalizedParentId)
          .execute();
        return this.parseStrictRows(
          rows.map((row) => ({ _id: row._id, tmbId: row.tmb_id })),
          AppOwnerRefReadSchema
        ) as AppSubtreeNodeViewMap[TView][];
      }
      case 'referenceSource': {
        const rows = await executor
          .selectFrom(AppTableName)
          .select(REFERENCE_SOURCE_NODE_COLUMNS)
          .where('team_id', '=', normalizedTeamId)
          .where('parent_id', '=', normalizedParentId)
          .execute();
        return this.parseStrictRows(
          rows.map((row) => ({ _id: row._id, type: row.type, deleteTime: row.delete_time })),
          AppReferenceSourceNodeReadSchema
        ) as AppSubtreeNodeViewMap[TView][];
      }
      case 'deleteCleanup': {
        const rows = await executor
          .selectFrom(AppTableName)
          .select(DELETE_NODE_COLUMNS)
          .where('team_id', '=', normalizedTeamId)
          .where('parent_id', '=', normalizedParentId)
          .execute();
        return this.parseStrictRows(
          rows.map((row) => ({ _id: row._id, type: row.type, avatar: row.avatar })),
          AppDeleteNodeReadSchema
        ) as AppSubtreeNodeViewMap[TView][];
      }
    }
  }

  async listParentLinksByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<AppParentLinkDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }
    const rows = await executor
      .selectFrom(AppTableName)
      .select(PARENT_LINK_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .execute();
    return this.parseStrictRows(
      rows.map((row) => ({ _id: row._id, parentId: row.parent_id })),
      AppParentLinkReadSchema
    );
  }

  async findActiveIdsByTeamAndIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return [];
    }
    const results: string[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppTableName)
        .select('_id')
        .where('_id', 'in', chunk)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .execute();
      for (const parsed of this.parseStrictRows(rows, AppIdReadSchema)) {
        results.push(parsed._id);
      }
    }
    return results;
  }

  async listDeletedIdsByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return [];
    }
    const results: string[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppTableName)
        .select('_id')
        .where('_id', 'in', chunk)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is not', null)
        .execute();
      for (const parsed of this.parseStrictRows(rows, AppIdReadSchema)) {
        results.push(parsed._id);
      }
    }
    return results;
  }

  async listWorkflowToolIdsByTeamAndIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return [];
    }
    const results: string[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppTableName)
        .select('_id')
        .where('_id', 'in', chunk)
        .where('team_id', '=', normalizedTeamId)
        .where('type', '=', AppTypeEnum.workflowTool)
        .execute();
      for (const parsed of this.parseStrictRows(rows, AppIdReadSchema)) {
        results.push(parsed._id);
      }
    }
    return results;
  }

  async listBasicInfoByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<AppBasicInfoDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }
    let normalizedTeamId: string | undefined;
    if (teamId !== undefined) {
      const parsed = this.tryNormalizeId(teamId);
      if (parsed === null) {
        return [];
      }
      normalizedTeamId = parsed;
    }

    const results: AppBasicInfoDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(AppTableName)
        .select(BASIC_INFO_COLUMNS)
        .where('_id', 'in', chunk);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const rows = await query.execute();
      for (const parsed of this.parseList(rows, AppBasicInfoReadSchema)) {
        results.push(parsed);
      }
    }
    return results;
  }

  async listNameAndDeletedByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<AppNameAndDeletedDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }
    const results: AppNameAndDeletedDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppTableName)
        .select(NAME_AND_DELETED_COLUMNS)
        .where('_id', 'in', chunk)
        .execute();
      for (const parsed of this.parseList(
        rows.map((row) => ({ _id: row._id, name: row.name, deleteTime: row.delete_time })),
        AppNameAndDeletedReadSchema
      )) {
        results.push(parsed);
      }
    }
    return results;
  }

  async listAuditSummariesByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<AppAuditSummaryDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return [];
    }
    const results: AppAuditSummaryDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppTableName)
        .select(AUDIT_SUMMARY_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .execute();
      for (const parsed of this.parseList(
        rows.map((row) => ({
          _id: row._id,
          name: row.name,
          avatar: row.avatar,
          type: row.type,
          deleteTime: row.delete_time
        })),
        AppAuditSummaryReadSchema
      )) {
        results.push(parsed);
      }
    }
    return results;
  }

  async listTransferItemsByOwner({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: { teamId: string; tmbId: string } & DbReadOptions): Promise<AppTransferItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return [];
    }
    const rows = await executor
      .selectFrom(AppTableName)
      .select(TRANSFER_ITEM_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .execute();
    return this.parseStrictRows(
      rows.map((row) => ({
        _id: row._id,
        name: row.name,
        type: row.type,
        deleteTime: row.delete_time
      })),
      AppTransferItemReadSchema
    );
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    if (ids !== undefined) {
      const uniqueIds = toUniqueEntityIds(ids);
      if (uniqueIds.length === 0) {
        return [];
      }
      const results: AppOwnerRefDTO[] = [];
      for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        let query = executor
          .selectFrom(AppTableName)
          .select(OWNER_REF_COLUMNS)
          .where('team_id', '=', normalizedTeamId)
          .where('_id', 'in', chunk);
        if (activeOnly) {
          query = query.where('delete_time', 'is', null);
        }
        const rows = await query.execute();
        for (const parsed of this.parseStrictRows(
          rows.map((row) => ({ _id: row._id, tmbId: row.tmb_id })),
          AppOwnerRefReadSchema
        )) {
          results.push(parsed);
        }
      }
      return results;
    }

    let query = executor
      .selectFrom(AppTableName)
      .select(OWNER_REF_COLUMNS)
      .where('team_id', '=', normalizedTeamId);
    if (activeOnly) {
      query = query.where('delete_time', 'is', null);
    }
    const rows = await query.execute();
    return this.parseStrictRows(
      rows.map((row) => ({ _id: row._id, tmbId: row.tmb_id })),
      AppOwnerRefReadSchema
    );
  }

  async listByTeamAndIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<AppDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return [];
    }
    const results: AppDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppTableName)
        .select(APP_FULL_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .execute();
      for (const parsed of this.parseList(rows.map(mapFullRow))) {
        results.push(parsed);
      }
    }
    return results;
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return [];
    }

    const selectedFields: AppField[] = [];
    const seenFields = new Set<AppField>();
    const columnSet = new Set<keyof AppSelectableRow>(['_id']);
    for (const field of fields) {
      if (APP_FIELD_SET.has(field) && !seenFields.has(field)) {
        seenFields.add(field);
        selectedFields.push(field);
        for (const col of APP_FIELD_TO_SQL_COLUMNS[field]) {
          columnSet.add(col);
        }
      }
    }
    const selectColumns = [...columnSet];

    const results: AppPartialDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppTableName)
        .select(selectColumns)
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .execute();
      for (const parsed of this.parseList(
        rows.map((row) =>
          mapPartialRow(row as Partial<AppSelectableRow> & { _id: string }, selectedFields)
        ),
        AppPartialReadSchema
      )) {
        results.push(parsed);
      }
    }
    return results;
  }

  async listLegacyMcpChildApps({
    teamId,
    parentId,
    tx,
    useReadReplica
  }: { teamId: string; parentId: string } & DbReadOptions): Promise<AppLegacyMcpChildDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedParentId = this.tryNormalizeId(parentId);
    if (normalizedTeamId === null || normalizedParentId === null) {
      return [];
    }
    const rows = await executor
      .selectFrom(AppTableName)
      .select(LEGACY_MCP_CHILD_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('parent_id', '=', normalizedParentId)
      .execute();
    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        name: row.name,
        intro: mapIntroColumn(row.intro, row.intro_is_null),
        modules: parseOceanBaseJsonColumn(row.modules_json)
      })),
      AppLegacyMcpChildReadSchema
    );
  }

  async listMcpSummariesByIds({
    ids,
    types,
    tx,
    useReadReplica
  }: { ids: readonly string[]; types: readonly AppTypeEnum[] } & DbReadOptions): Promise<
    AppMcpSummaryDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0 || types.length === 0) {
      return [];
    }
    const results: AppMcpSummaryDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(AppTableName)
        .select(MCP_SUMMARY_COLUMNS)
        .where('_id', 'in', chunk);
      query =
        types.length === 1 ? query.where('type', '=', types[0]) : query.where('type', 'in', types);
      const rows = await query.execute();
      for (const parsed of this.parseList(
        rows.map((row) => ({
          _id: row._id,
          name: row.name,
          intro: mapIntroColumn(row.intro, row.intro_is_null),
          publishedVersionId: row.published_version_id
        })),
        AppMcpSummaryReadSchema
      )) {
        results.push(parsed);
      }
    }
    return results;
  }

  async listMcpAppsByIds({
    ids,
    types,
    tx,
    useReadReplica
  }: { ids: readonly string[]; types: readonly AppTypeEnum[] } & DbReadOptions): Promise<AppDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0 || types.length === 0) {
      return [];
    }
    const results: AppDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(AppTableName)
        .select(APP_FULL_COLUMNS)
        .where('_id', 'in', chunk);
      query =
        types.length === 1 ? query.where('type', '=', types[0]) : query.where('type', 'in', types);
      const rows = await query.execute();
      for (const parsed of this.parseList(rows.map(mapFullRow))) {
        results.push(parsed);
      }
    }
    return results;
  }

  async listActiveWorkflowTools({
    teamId,
    types,
    tx,
    useReadReplica
  }: { teamId: string; types: readonly AppTypeEnum[] } & DbReadOptions): Promise<
    AppWorkflowToolSummaryDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || types.length === 0) {
      return [];
    }
    let query = executor
      .selectFrom(AppTableName)
      .select(WORKFLOW_TOOL_SUMMARY_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null);
    query =
      types.length === 1 ? query.where('type', '=', types[0]) : query.where('type', 'in', types);
    const rows = await query.execute();
    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        name: row.name,
        intro: mapIntroColumn(row.intro, row.intro_is_null),
        tmbId: row.tmb_id,
        type: row.type,
        parentId: row.parent_id,
        inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission)
      })),
      AppWorkflowToolSummaryReadSchema
    );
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return [];
    }
    const pattern =
      nameSearch !== undefined && nameSearch.length > 0
        ? `%${escapeOceanBaseLikePattern(nameSearch.toLowerCase())}%`
        : undefined;
    const results: AppFavouriteSummaryDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(AppTableName)
        .select(FAVOURITE_SUMMARY_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk);
      if (pattern !== undefined) {
        query = query.where(sqlLikeWithEscape(sql`LOWER(${sql.ref('name')})`, pattern));
      }
      const rows = await query.execute();
      for (const parsed of this.parseList(
        rows.map((row) => ({
          _id: row._id,
          name: row.name,
          avatar: row.avatar,
          intro: mapIntroColumn(row.intro, row.intro_is_null)
        })),
        AppFavouriteSummaryReadSchema
      )) {
        results.push(parsed);
      }
    }
    return results;
  }

  async listSystemWorkflowTools({
    searchKey,
    limit,
    tx,
    useReadReplica
  }: { searchKey?: string; limit: number } & DbReadOptions): Promise<AppBasicInfoDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const safeLimit = clampQueryLimit(limit, { defaultLimit: 100, maxLimit: 200 });
    let query = executor
      .selectFrom(AppTableName)
      .select(BASIC_INFO_COLUMNS)
      .where('type', '=', AppTypeEnum.workflowTool);
    if (searchKey !== undefined && searchKey.length > 0) {
      const pattern = `%${escapeOceanBaseLikePattern(searchKey.toLowerCase())}%`;
      const exactId = isValidEntityId(searchKey) ? normalizeEntityId(searchKey) : undefined;
      query = query.where((eb) =>
        eb.or([
          sqlLikeWithEscape(sql`LOWER(${sql.ref('name')})`, pattern),
          sqlLikeWithEscape(sql`LOWER(${sql.ref('intro')})`, pattern),
          ...(exactId !== undefined ? [eb('_id', '=', exactId)] : [])
        ])
      );
    }
    const rows = await query
      .orderBy('update_time', 'desc')
      .orderBy('_id', 'desc')
      .limit(safeLimit)
      .execute();
    return this.parseList(rows, AppBasicInfoReadSchema);
  }

  async listTreeLinksForFilter({
    filter,
    tx,
    useReadReplica
  }: { filter: AppListFilter } & DbReadOptions): Promise<AppFolderStructureNodeDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalized = this.normalizeListFilter(filter);
    if (normalized === null) {
      return [];
    }

    const rows =
      this.totalListFilterParams(normalized) > LARGE_IN_BUDGET_THRESHOLD
        ? await this.fetchListRowsChunked({
            normalized,
            fetchChunk: (chunkFilter) =>
              this.applyNormalizedListFilter(
                executor.selectFrom(AppTableName).select(['_id', 'parent_id', 'type', 'tmb_id']),
                chunkFilter
              ).execute()
          })
        : await this.applyNormalizedListFilter(
            executor.selectFrom(AppTableName).select(FOLDER_STRUCTURE_COLUMNS),
            normalized
          ).execute();

    return this.parseStrictRows(
      rows.map((row) => ({ _id: row._id, parentId: row.parent_id, type: row.type })),
      AppFolderStructureNodeReadSchema
    );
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return [];
    }
    const columns = includePinnedFields ? PINNED_LIST_ITEM_COLUMNS : BASE_LIST_ITEM_COLUMNS;
    const results: AppListItemDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppTableName)
        .select(columns)
        .where('_id', 'in', chunk)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .execute();
      for (const parsed of this.parseList(rows.map(mapListItemRow), AppListItemReadSchema)) {
        results.push(parsed);
      }
    }
    return results;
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalized = this.normalizeListFilter(filter);
    if (normalized === null) {
      return [];
    }

    const columns = includePinnedFields ? PINNED_LIST_ITEM_COLUMNS : BASE_LIST_ITEM_COLUMNS;
    const boundedLimit =
      limit !== undefined && Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : undefined;

    if (this.totalListFilterParams(normalized) > LARGE_IN_BUDGET_THRESHOLD) {
      const chunkedRows = await this.fetchListRowsChunked({
        normalized,
        fetchChunk: (chunkFilter) =>
          this.applyNormalizedListFilter(
            executor
              .selectFrom(AppTableName)
              .select(
                includePinnedFields || pinnedFirst
                  ? PINNED_LIST_ITEM_COLUMNS
                  : BASE_LIST_ITEM_COLUMNS
              ),
            chunkFilter
          ).execute()
      });
      const sorted = this.sortListRowsInMemory(chunkedRows, sort, pinnedFirst);
      const sliced = boundedLimit !== undefined ? sorted.slice(0, boundedLimit) : sorted;
      return this.parseList(
        sliced.map((row) => {
          if (includePinnedFields || !('is_pinned' in row)) {
            return mapListItemRow(row);
          }
          const { is_pinned: _p, pinned_at: _pa, ...base } = row;
          return mapListItemRow(base);
        }),
        AppListItemReadSchema
      );
    }

    const baseQuery = this.applyListSort(
      this.applyNormalizedListFilter(executor.selectFrom(AppTableName).select(columns), normalized),
      sort,
      pinnedFirst
    );
    const rows =
      boundedLimit !== undefined
        ? await baseQuery.limit(boundedLimit).execute()
        : await baseQuery.execute();
    return this.parseList(rows.map(mapListItemRow), AppListItemReadSchema);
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
    const executor = this.readDb({ tx, useReadReplica });
    if (!Number.isFinite(limit) || limit <= 0) {
      return { list: [], total: 0 };
    }
    const normalized = this.normalizeListFilter(filter);
    if (normalized === null) {
      return { list: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = Math.trunc(limit);
    const columns = includePinnedFields ? PINNED_LIST_ITEM_COLUMNS : BASE_LIST_ITEM_COLUMNS;
    const totalParams = this.totalListFilterParams(normalized);
    // pinnedFirst 单语句 LEFT JOIN 会绑定两份过滤参数，预算按一半控制以保持单条 SQL ≤ 1,500 参数。
    const chunkThreshold = pinnedFirst
      ? Math.floor(LARGE_IN_BUDGET_THRESHOLD / 2)
      : LARGE_IN_BUDGET_THRESHOLD;

    if (totalParams > chunkThreshold) {
      const chunkedRows = await this.fetchListRowsChunked({
        normalized,
        fetchChunk: (chunkFilter) =>
          this.applyNormalizedListFilter(
            executor
              .selectFrom(AppTableName)
              .select(
                includePinnedFields || pinnedFirst
                  ? PINNED_LIST_ITEM_COLUMNS
                  : BASE_LIST_ITEM_COLUMNS
              ),
            chunkFilter
          ).execute()
      });
      const sorted = this.sortListRowsInMemory(chunkedRows, sort, pinnedFirst);
      const sliced = sorted.slice(safeOffset, safeOffset + safeLimit);
      return {
        list: this.parseList(
          sliced.map((row) => {
            if (includePinnedFields || !('is_pinned' in row)) {
              return mapListItemRow(row);
            }
            const { is_pinned: _p, pinned_at: _pa, ...base } = row;
            return mapListItemRow(base);
          }),
          AppListItemReadSchema
        ),
        total: sorted.length
      };
    }

    if (pinnedFirst) {
      // 单条 SQL LEFT JOIN 保证总数与当前页出自同一 MVCC 快照（等价 Mongo $facet），越界页仍保留真实 total。
      // 通过回调参数 eb 内联派生表子查询，对齐 chatSetting 写法并避免 fastgpt/no-parallel-tx-session 误判。
      const joinedRows = await executor
        .selectFrom((eb) =>
          this.applyNormalizedListFilter(
            eb.selectFrom(AppTableName).select((sub) => sub.fn.countAll<string>().as('__total')),
            normalized
          ).as('c')
        )
        .leftJoin(
          (eb) =>
            this.applyListSort(
              this.applyNormalizedListFilter(
                eb.selectFrom(AppTableName).select(PINNED_LIST_ITEM_COLUMNS),
                normalized
              ),
              sort,
              true
            )
              .offset(safeOffset)
              .limit(safeLimit)
              .as('p'),
          (join) => join.on(sql<SqlBool>`1 = 1`)
        )
        .select([
          'c.__total',
          'p._id',
          'p.parent_id',
          'p.avatar',
          'p.type',
          'p.name',
          'p.intro',
          'p.intro_is_null',
          'p.tmb_id',
          'p.create_time',
          'p.update_time',
          'p.update_time_is_null',
          'p.plugin_data_json',
          'p.inherit_permission',
          'p.published_version_id',
          'p.is_pinned',
          'p.pinned_at'
        ])
        .execute();

      const total = Number(joinedRows[0]?.__total ?? 0);
      if (total === 0) {
        return { list: [], total: 0 };
      }

      type JoinedPinnedRow = {
        _id: string;
        parent_id: string | null;
        avatar: string | null;
        type: string;
        name: string | null;
        intro: string | null;
        intro_is_null: number;
        tmb_id: string;
        create_time: Date | null;
        update_time: Date | null;
        update_time_is_null: number;
        plugin_data_json: unknown;
        inherit_permission: number | null;
        published_version_id: string | null;
        is_pinned: number | null;
        pinned_at: Date | null;
      };
      const matchedRows: JoinedPinnedRow[] = [];
      for (const row of joinedRows) {
        if (row._id !== null) {
          matchedRows.push(row as JoinedPinnedRow);
        }
      }
      if (matchedRows.length === 0) {
        return { list: [], total };
      }

      const sortedPage = this.sortListRowsInMemory(matchedRows, sort, true);
      return {
        list: this.parseList(
          sortedPage.map((row) => {
            if (includePinnedFields) {
              return mapListItemRow(row);
            }
            const { is_pinned: _p, pinned_at: _pa, ...base } = row;
            return mapListItemRow(base);
          }),
          AppListItemReadSchema
        ),
        total
      };
    }

    const countRow = await this.applyNormalizedListFilter(
      executor.selectFrom(AppTableName).select((eb) => eb.fn.countAll<string>().as('total')),
      normalized
    ).executeTakeFirstOrThrow();
    const total = Number(countRow.total);
    if (total === 0 || safeOffset >= total) {
      return { list: [], total };
    }

    const rows = await this.applyListSort(
      this.applyNormalizedListFilter(executor.selectFrom(AppTableName).select(columns), normalized),
      sort,
      false
    )
      .offset(safeOffset)
      .limit(safeLimit)
      .execute();
    return {
      list: this.parseList(rows.map(mapListItemRow), AppListItemReadSchema),
      total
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
    const executor = this.readDb({ tx, useReadReplica });
    const parsedTeamId = this.parseOptionalId(teamId);
    const parsedAppId = this.parseOptionalId(appId);
    if (!parsedTeamId.valid || !parsedAppId.valid) {
      return { list: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, { defaultLimit: 20, maxLimit: 500 });
    const pattern =
      appName !== undefined && appName.length > 0
        ? `%${escapeOceanBaseLikePattern(appName.toLowerCase())}%`
        : undefined;

    const applyFilter = <TO>(query: SelectQueryBuilder<AppDatabase, typeof AppTableName, TO>) => {
      let q = query;
      if (parsedAppId.id !== undefined) {
        q = q.where('_id', '=', parsedAppId.id);
      }
      if (parsedTeamId.id !== undefined) {
        q = q.where('team_id', '=', parsedTeamId.id);
      }
      if (pattern !== undefined) {
        q = q.where(sqlLikeWithEscape(sql`LOWER(${sql.ref('name')})`, pattern));
      }
      return q;
    };

    const countRow = await applyFilter(
      executor.selectFrom(AppTableName).select((eb) => eb.fn.countAll<string>().as('total'))
    ).executeTakeFirstOrThrow();
    const total = Number(countRow.total);
    if (total === 0 || safeOffset >= total) {
      return { list: [], total };
    }

    const rows = await applyFilter(executor.selectFrom(AppTableName).select(ADMIN_SEARCH_COLUMNS))
      .orderBy('_id', 'desc')
      .offset(safeOffset)
      .limit(safeLimit)
      .execute();

    return {
      total,
      list: this.parseList(
        rows.map((row) => ({
          _id: row._id,
          name: row.name,
          intro: mapIntroColumn(row.intro, row.intro_is_null),
          tmbId: row.tmb_id,
          teamId: row.team_id
        })),
        AppAdminSearchItemReadSchema
      )
    };
  }

  iterateTeamPublishedVersionIds({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): AsyncGenerator<string> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);

    return (async function* () {
      if (normalizedTeamId === null) {
        return;
      }
      let lastId: string | undefined;
      while (true) {
        let query = executor
          .selectFrom(AppTableName)
          .select(['_id', 'published_version_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('delete_time', 'is', null)
          .where('published_version_id', 'is not', null)
          .orderBy('_id', 'asc')
          .limit(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE);
        if (lastId !== undefined) {
          query = query.where('_id', '>', lastId);
        }
        const rows = await query.execute();
        if (rows.length === 0) {
          break;
        }
        for (const row of rows) {
          const parsed = AppPublishedPointerReadSchema.partial().safeParse({
            publishedVersionId: row.published_version_id
          });
          if (parsed.success && parsed.data.publishedVersionId !== undefined) {
            yield parsed.data.publishedVersionId;
          }
        }
        lastId = rows[rows.length - 1]?._id;
        if (rows.length < DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE || lastId === undefined) {
          break;
        }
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }
    const parsedAfter = this.parseOptionalId(afterAppId);
    if (!parsedAfter.valid) {
      return [];
    }
    const safeLimit = clampQueryLimit(limit, { defaultLimit: 100, maxLimit: 1000 });
    let query = executor
      .selectFrom(AppTableName)
      .select(PUBLISHED_POINTER_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .where('published_version_id', 'is not', null);
    if (parsedAfter.id !== undefined) {
      query = query.where('_id', '>', parsedAfter.id);
    }
    const rows = await query.orderBy('_id', 'asc').limit(safeLimit).execute();
    return this.parseList(
      rows.map((row) => ({ _id: row._id, publishedVersionId: row.published_version_id })),
      AppPublishedPointerReadSchema
    );
  }

  async listPublishedAppsByTeam({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids?: readonly string[] } & DbReadOptions): Promise<
    AppPublishedLookupSummaryDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = ids === undefined ? undefined : toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds?.length === 0) {
      return [];
    }
    if (uniqueIds !== undefined) {
      const results: AppPublishedLookupSummaryDTO[] = [];
      for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const rows = await executor
          .selectFrom(AppTableName)
          .select(PUBLISHED_LOOKUP_SUMMARY_COLUMNS)
          .where('team_id', '=', normalizedTeamId)
          .where('_id', 'in', chunk)
          .where('delete_time', 'is', null)
          .where('published_version_id', 'is not', null)
          .execute();
        for (const parsed of this.parseList(
          rows.map(mapPublishedLookupRow),
          AppPublishedLookupSummaryReadSchema
        )) {
          results.push(parsed);
        }
      }
      return results;
    }

    const rows = await executor
      .selectFrom(AppTableName)
      .select(PUBLISHED_LOOKUP_SUMMARY_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .where('published_version_id', 'is not', null)
      .execute();
    return this.parseList(rows.map(mapPublishedLookupRow), AppPublishedLookupSummaryReadSchema);
  }

  async listModelIssueCandidates({
    teamId,
    category,
    tx,
    useReadReplica
  }: { teamId: string; category: 'agent' | 'tool' } & DbReadOptions): Promise<
    AppModelIssueCandidateDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }
    let query = executor
      .selectFrom(AppTableName)
      .select(MODEL_ISSUE_CANDIDATE_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .where('has_model_issues', '=', 1);
    query =
      category === 'agent'
        ? query.where('type', 'in', AppTypeList)
        : query.where('type', '=', AppTypeEnum.workflowTool);
    const rows = await query.orderBy('update_time', 'desc').orderBy('_id', 'desc').execute();
    return this.parseList(
      rows.map((row) => ({
        ...mapPublishedLookupRow(row),
        modelIssues: parseOceanBaseJsonColumn(row.model_issues_json)
      })),
      AppModelIssueCandidateReadSchema
    );
  }

  async findModelIssueScanPage({
    teamId,
    afterAppId,
    existingModelIds,
    limit
  }: {
    teamId?: string;
    afterAppId?: string;
    existingModelIds?: readonly string[];
    limit: number;
  }): Promise<AppModelIssueScanRow[]> {
    const executor = this.readDb({ useReadReplica: false });
    const normalizedTeamId = teamId === undefined ? undefined : this.tryNormalizeId(teamId);
    const parsedAfter = this.parseOptionalId(afterAppId);
    if (normalizedTeamId === null || !parsedAfter.valid) {
      return [];
    }
    if (existingModelIds !== undefined && existingModelIds.length === 0) {
      return [];
    }

    const applyBaseFilter = <TO>(
      query: SelectQueryBuilder<AppDatabase, typeof AppTableName, TO>
    ) => {
      let q = query
        .where('delete_time', 'is', null)
        .where('type', 'in', PUBLISHED_MODEL_APP_TYPES)
        .where('published_version_id', 'is not', null);
      if (normalizedTeamId !== undefined) {
        q = q.where('team_id', '=', normalizedTeamId);
      }
      if (parsedAfter.id !== undefined) {
        q = q.where('_id', '>', parsedAfter.id);
      }
      return q;
    };

    const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0;
    if (safeLimit === 0) {
      return [];
    }

    if (existingModelIds === undefined) {
      const rows = await applyBaseFilter(
        executor.selectFrom(AppTableName).select(MODEL_ISSUE_SCAN_COLUMNS)
      )
        .orderBy('_id', 'asc')
        .limit(safeLimit)
        .execute();
      return rows.map((row) => AppModelIssueScanReadSchema.parse(mapModelIssueScanRow(row)));
    }

    // 与 Mongo 一致保留空字符串 ''，避免将 [''] 静默短路或丢弃混合数组中的 ''。
    const uniqueModelIds = [...new Set(existingModelIds)];
    if (uniqueModelIds.length === 0) {
      return [];
    }

    // 无论规模大小均在单条带租户/状态/游标谓词的 EXISTS 快照查询内过滤，避免跨租户无界拉取与父子读撕裂。
    const byId = new Map<string, Parameters<typeof mapModelIssueScanRow>[0]>();
    for (const modelChunk of this.chunkBatch(uniqueModelIds, LARGE_IN_CHUNK_SIZE)) {
      const rows = await applyBaseFilter(
        executor.selectFrom(AppTableName).select(MODEL_ISSUE_SCAN_COLUMNS)
      )
        .where('has_model_issues', '=', 1)
        .where((eb) =>
          eb.exists((sub) =>
            sub
              .selectFrom(AppModelIssueTableName)
              .select(sql<number>`1`.as('matched'))
              .whereRef(`${AppModelIssueTableName}.app_id`, '=', `${AppTableName}._id`)
              .where(
                `${AppModelIssueTableName}.model_id_hash`,
                'in',
                modelChunk.map(hashOceanBaseUtf8Sha256)
              )
              .where(
                sql<boolean>`${sql.ref(`${AppModelIssueTableName}.model_id`)} IN (${sql.join(
                  modelChunk.map(sqlOceanBaseUtf8Bin)
                )})`
              )
          )
        )
        .orderBy('_id', 'asc')
        .limit(safeLimit)
        .execute();
      for (const row of rows) {
        if (!byId.has(row._id)) {
          byId.set(row._id, row);
        }
      }
    }
    if (byId.size === 0) {
      return [];
    }

    return [...byId.values()]
      .sort((left, right) => compareOceanBaseUtf8(left._id, right._id))
      .slice(0, safeLimit)
      .map((row) => AppModelIssueScanReadSchema.parse(mapModelIssueScanRow(row)));
  }

  async findModelIssueScanRow({
    _id,
    teamId,
    publishedVersionId
  }: Pick<
    AppModelIssueScanRow,
    '_id' | 'teamId' | 'publishedVersionId'
  >): Promise<AppModelIssueScanRow | null> {
    const executor = this.readDb({ useReadReplica: false });
    if (!publishedVersionId) {
      return null;
    }
    const normalizedId = this.normalizeId(_id);
    const normalizedTeamId = this.normalizeId(teamId);
    const normalizedVersionId = this.normalizeId(publishedVersionId);
    const row = await executor
      .selectFrom(AppTableName)
      .select(MODEL_ISSUE_SCAN_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .where('type', 'in', PUBLISHED_MODEL_APP_TYPES)
      .where('published_version_id', '=', normalizedVersionId)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(row ? mapModelIssueScanRow(row) : null, AppModelIssueScanReadSchema);
  }

  async updateModelIssuesIfCurrent({
    expected,
    patch,
    matchUpdateTime = false,
    tx
  }: {
    expected: AppModelIssueScanRow;
    patch: {
      handledModelIds: readonly string[];
      issues: readonly AppModelIssue[];
      existingOnly?: boolean;
    };
    matchUpdateTime?: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    if (!expected.publishedVersionId) {
      return false;
    }
    const normalizedId = this.normalizeId(expected._id);
    const normalizedTeamId = this.normalizeId(expected.teamId);
    const normalizedVersionId = this.normalizeId(expected.publishedVersionId);

    return writeTx.run(async (exec, activeTx) => {
      const locked = await exec
        .selectFrom(AppTableName)
        .select(['_id', 'model_issues_json', 'update_time', 'update_time_is_null'])
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .where('published_version_id', '=', normalizedVersionId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) {
        return false;
      }

      if (matchUpdateTime) {
        const currentUpdateTime = mapUpdateTimeColumn(
          locked.update_time,
          locked.update_time_is_null
        );
        if (!areDatesEqual(currentUpdateTime, expected.updateTime)) {
          return false;
        }
      }

      const parsedRawIssues = parseOceanBaseJsonColumn(locked.model_issues_json);
      const currentIssues = Array.isArray(parsedRawIssues) ? parsedRawIssues : [];
      const handledSet = new Set(patch.handledModelIds);
      const retained = currentIssues.filter((item) => {
        if (!isPlainRecord(item) || typeof item.modelId !== 'string') {
          return true;
        }
        return !handledSet.has(item.modelId);
      });
      const added = patch.existingOnly
        ? patch.issues.filter((next) =>
            currentIssues.some(
              (cur) =>
                isPlainRecord(cur) && cur.modelId === next.modelId && (cur.slot ?? null) === null
            )
          )
        : patch.issues;
      const nextIssues = [...retained, ...added];

      await exec
        .updateTable(AppTableName)
        .set({
          model_issues_json: nextIssues.length > 0 ? JSON.stringify(nextIssues) : null
        })
        .where('_id', '=', normalizedId)
        .limit(1)
        .execute();

      // 仅向 app_model_issues 索引子表投影具备合法字符串 modelId/status 的条目，主表 JSON 仍原样保留历史脏项。
      const indexableIssues: Array<{ modelId: string; status: string; modelType?: string }> = [];
      for (const item of nextIssues) {
        if (
          isPlainRecord(item) &&
          typeof item.modelId === 'string' &&
          typeof item.status === 'string'
        ) {
          indexableIssues.push({
            modelId: item.modelId,
            status: item.status,
            ...(typeof item.modelType === 'string' ? { modelType: item.modelType } : {})
          });
        }
      }
      await this.replaceModelIssueRows({
        executor: exec,
        appId: normalizedId,
        modelIssues: indexableIssues,
        activeTx
      });
      return true;
    });
  }

  async listDueScheduledTriggers({
    now,
    tx,
    useReadReplica
  }: { now: Date } & DbReadOptions): Promise<AppScheduledTriggerDueDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const rows = await executor
      .selectFrom(AppTableName)
      .select(SCHEDULED_TRIGGER_DUE_COLUMNS)
      .where('has_scheduled_trigger_config', '=', 1)
      .where('scheduled_trigger_next_time', '<=', now)
      .execute();
    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        name: row.name,
        teamId: row.team_id,
        tmbId: row.tmb_id,
        publishedVersionId: row.published_version_id,
        scheduledTriggerNextTime: row.scheduled_trigger_next_time,
        scheduledTriggerConfig: parseOceanBaseJsonColumn(row.scheduled_trigger_config_json)
      })),
      AppScheduledTriggerDueReadSchema
    );
  }

  async count({
    teamId,
    teamIds,
    types,
    tx,
    useReadReplica
  }: AppCountFilter & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    if (types !== undefined && types.length === 0) {
      return 0;
    }

    const scopedTeamIds = resolveEntityIdScope({ singleId: teamId, multiIds: teamIds });
    if (scopedTeamIds === null) {
      return 0;
    }

    const applyTypes = <TO>(query: SelectQueryBuilder<AppDatabase, typeof AppTableName, TO>) => {
      if (types === undefined) {
        return query;
      }
      return types.length === 1
        ? query.where('type', '=', types[0])
        : query.where('type', 'in', types);
    };

    if (scopedTeamIds !== undefined) {
      let total = 0;
      for (const chunk of this.chunkBatch(scopedTeamIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const row = await applyTypes(
          executor
            .selectFrom(AppTableName)
            .select((eb) => eb.fn.countAll<string>().as('total'))
            .where('team_id', 'in', chunk)
        ).executeTakeFirstOrThrow();
        total += Number(row.total);
      }
      return total;
    }

    const row = await applyTypes(
      executor.selectFrom(AppTableName).select((eb) => eb.fn.countAll<string>().as('total'))
    ).executeTakeFirstOrThrow();
    return Number(row.total);
  }

  async create({ data, tx }: { data: CreateAppWriteInput } & DbWriteOptions): Promise<AppDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CreateAppWriteSchema.parse(data);
    const id = createEntityId();
    const now = new Date();
    const parentId = parsed.parentId ?? null;
    const introIsNull = parsed.intro === null ? 1 : 0;
    const introValue = parsed.intro === null ? null : (parsed.intro ?? '');
    const inheritPermission = parsed.inheritPermission ?? true;

    const row = {
      _id: id,
      parent_id: parentId,
      ancestor_ids: parsed.ancestorIds !== undefined ? JSON.stringify(parsed.ancestorIds) : null,
      team_id: parsed.teamId,
      tmb_id: parsed.tmbId,
      name: parsed.name,
      type: parsed.type,
      version: parsed.version ?? null,
      avatar: parsed.avatar ?? null,
      intro: introValue,
      intro_is_null: introIsNull,
      template_id: parsed.templateId ?? null,
      update_time: now,
      update_time_is_null: 0,
      create_time: now,
      modules_json: null,
      edges_json: null,
      chat_config_json: null,
      resource_refs_json: null,
      plugin_data_json: parsed.pluginData !== undefined ? JSON.stringify(parsed.pluginData) : null,
      scheduled_trigger_config_json: null,
      scheduled_trigger_next_time: null,
      published_version_id: null,
      model_issues_json: null,
      inherit_permission: inheritPermission ? 1 : 0,
      favourite: null,
      quick: null,
      is_pinned: null,
      pinned_at: null,
      default_permission: null,
      inited: null,
      delete_time: null
    };

    if (parsed.ancestorIds === undefined || parsed.ancestorIds.length === 0) {
      await this.withUniqueConflict(
        () => writeTx.executor.insertInto(AppTableName).values(row).execute(),
        { table: AppTableName }
      );
    } else {
      await writeTx.run(async (exec, activeTx) => {
        await this.withUniqueConflict(() => exec.insertInto(AppTableName).values(row).execute(), {
          table: AppTableName
        });
        await this.replaceAncestorRows({
          executor: exec,
          appId: id,
          teamId: parsed.teamId,
          type: parsed.type,
          ancestorIds: parsed.ancestorIds!,
          activeTx
        });
      });
    }

    return this.parseRow({
      _id: id,
      parentId,
      ...(parsed.ancestorIds !== undefined ? { ancestorIds: parsed.ancestorIds } : {}),
      teamId: parsed.teamId,
      tmbId: parsed.tmbId,
      name: parsed.name,
      type: parsed.type,
      ...(parsed.version !== undefined ? { version: parsed.version } : {}),
      ...(parsed.avatar !== undefined ? { avatar: parsed.avatar } : {}),
      intro: parsed.intro ?? '',
      ...(parsed.templateId !== undefined ? { templateId: parsed.templateId } : {}),
      updateTime: now,
      createTime: now,
      ...(parsed.pluginData !== undefined ? { pluginData: parsed.pluginData } : {}),
      inheritPermission,
      deleteTime: null
    });
  }

  async updatePublishedVersionAndNodeVersion({
    id,
    versionId,
    modelIssues,
    tx
  }: {
    id: string;
    versionId: string;
    modelIssues?: AppModelIssue[];
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedAppId = this.tryNormalizeId(id);
    const normalizedVersionId = this.tryNormalizeId(versionId);
    if (normalizedAppId === null || normalizedVersionId === null) {
      return false;
    }

    return writeTx.run(async (exec, activeTx) => {
      const locked = await exec
        .selectFrom(AppTableName)
        .select(['_id', 'plugin_data_json'])
        .where('_id', '=', normalizedAppId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) {
        return false;
      }

      const nextModelIssuesJson =
        modelIssues === undefined
          ? undefined
          : modelIssues.length > 0
            ? JSON.stringify(modelIssues)
            : null;

      await exec
        .updateTable(AppTableName)
        .set({
          published_version_id: normalizedVersionId,
          plugin_data_json: mergePluginDataNodeVersion(
            locked.plugin_data_json,
            normalizedVersionId
          ),
          ...(nextModelIssuesJson !== undefined ? { model_issues_json: nextModelIssuesJson } : {})
        })
        .where('_id', '=', normalizedAppId)
        .limit(1)
        .execute();

      if (modelIssues !== undefined) {
        await this.replaceModelIssueRows({
          executor: exec,
          appId: normalizedAppId,
          modelIssues,
          activeTx
        });
      }
      return true;
    });
  }

  async updateTypeById({
    id,
    type,
    updateTime,
    tx
  }: { id: string; type: AppTypeEnum; updateTime?: Date } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }
    const nextTime = updateTime ?? new Date();

    return writeTx.run(async (exec) => {
      const res = await exec
        .updateTable(AppTableName)
        .set({
          type,
          update_time: nextTime,
          update_time_is_null: 0
        })
        .where('_id', '=', normalizedId)
        .limit(1)
        .executeTakeFirst();
      const matched = Number(res.numUpdatedRows ?? 0n) === 1;
      if (matched) {
        await exec
          .updateTable(AppAncestorTableName)
          .set({ type })
          .where('app_id', '=', normalizedId)
          .execute();
      }
      return matched;
    });
  }

  async updateMetadataAndReturnPreviousAvatar({
    id,
    data,
    tx
  }: { id: string; data: UpdateAppMetadataWriteInput } & DbWriteOptions): Promise<{
    previousAvatar?: string;
  } | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const parsed = UpdateAppMetadataWriteSchema.parse(data);

    return writeTx.run(async (exec) => {
      const locked = await exec
        .selectFrom(AppTableName)
        .select(['_id', 'avatar'])
        .where('_id', '=', normalizedId)
        .where('delete_time', 'is', null)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) {
        return null;
      }

      const updatePayload: {
        update_time: Date;
        update_time_is_null: number;
        name?: string;
        type?: string;
        avatar?: string;
        intro?: string | null;
        intro_is_null?: number;
      } = {
        update_time: parsed.updateTime,
        update_time_is_null: 0
      };
      if (parsed.name !== undefined && parsed.name.length > 0) {
        updatePayload.name = parsed.name;
      }
      if (parsed.type !== undefined) {
        updatePayload.type = parsed.type;
      }
      if (parsed.avatar !== undefined && parsed.avatar.length > 0) {
        updatePayload.avatar = parsed.avatar;
      }
      if (parsed.intro !== undefined) {
        updatePayload.intro = parsed.intro;
        updatePayload.intro_is_null = parsed.intro === null ? 1 : 0;
      }

      await exec
        .updateTable(AppTableName)
        .set(updatePayload)
        .where('_id', '=', normalizedId)
        .limit(1)
        .execute();

      if (parsed.type !== undefined) {
        await exec
          .updateTable(AppAncestorTableName)
          .set({ type: parsed.type })
          .where('app_id', '=', normalizedId)
          .execute();
      }

      return {
        previousAvatar: typeof locked.avatar === 'string' ? locked.avatar : undefined
      };
    });
  }

  async updateAvatarByParent({
    teamId,
    parentId,
    avatar,
    tx
  }: { teamId: string; parentId: string; avatar: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedParentId = this.tryNormalizeId(parentId);
    if (normalizedTeamId === null || normalizedParentId === null) {
      return 0;
    }

    const res = await executor
      .updateTable(AppTableName)
      .set({ avatar })
      .where('team_id', '=', normalizedTeamId)
      .where('parent_id', '=', normalizedParentId)
      .where((eb) =>
        eb.or([
          eb('avatar', 'is', null),
          sql<boolean>`BINARY ${sql.ref('avatar')} != BINARY ${sqlOceanBaseUtf8Bin(avatar)}`
        ])
      )
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n);
  }

  async moveById({
    id,
    parentId,
    ancestorIds,
    inheritPermission,
    updateTime,
    tx
  }: MoveAppWriteInput & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = MoveAppWriteSchema.parse({
      id,
      parentId,
      ancestorIds,
      inheritPermission,
      updateTime
    });

    if (parsed.ancestorIds === undefined) {
      const res = await writeTx.executor
        .updateTable(AppTableName)
        .set({
          parent_id: parsed.parentId,
          update_time: parsed.updateTime,
          update_time_is_null: 0,
          ...(parsed.inheritPermission !== undefined
            ? { inherit_permission: parsed.inheritPermission ? 1 : 0 }
            : {})
        })
        .where('_id', '=', parsed.id)
        .limit(1)
        .executeTakeFirst();
      return Number(res.numUpdatedRows ?? 0n) === 1;
    }

    return writeTx.run(async (exec, activeTx) => {
      const locked = await exec
        .selectFrom(AppTableName)
        .select(['_id', 'team_id', 'type'])
        .where('_id', '=', parsed.id)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) {
        return false;
      }

      await exec
        .updateTable(AppTableName)
        .set({
          parent_id: parsed.parentId,
          ancestor_ids: JSON.stringify(parsed.ancestorIds),
          update_time: parsed.updateTime,
          update_time_is_null: 0,
          ...(parsed.inheritPermission !== undefined
            ? { inherit_permission: parsed.inheritPermission ? 1 : 0 }
            : {})
        })
        .where('_id', '=', parsed.id)
        .limit(1)
        .execute();

      await this.replaceAncestorRows({
        executor: exec,
        appId: parsed.id,
        teamId: locked.team_id,
        type: locked.type,
        ancestorIds: parsed.ancestorIds!,
        activeTx
      });
      return true;
    });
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
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || updates.length === 0) {
      return;
    }

    // 同一文件夹出现多次更新时保持后写入胜出语义，并按 _id 升序加锁降低并发死锁概率。
    const normalizedMap = new Map<string, string[]>();
    for (const item of updates) {
      const normalizedId = this.tryNormalizeId(item.id);
      if (normalizedId !== null) {
        normalizedMap.set(
          normalizedId,
          item.ancestorIds.map((ancestorId) => this.normalizeId(ancestorId))
        );
      }
    }
    if (normalizedMap.size === 0) {
      return;
    }
    const sortedIds = [...normalizedMap.keys()].sort(compareOceanBaseUtf8);

    await writeTx.run(async (exec, activeTx) => {
      for (const chunk of this.chunkBatch(sortedIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const matchedRows = await exec
          .selectFrom(AppTableName)
          .select('_id')
          .where('_id', 'in', chunk)
          .where('team_id', '=', normalizedTeamId)
          .where('type', '=', type)
          .orderBy('_id', 'asc')
          .forUpdate()
          .execute();
        if (matchedRows.length === 0) {
          continue;
        }
        const matchedIds = matchedRows.map((row) => row._id);

        for (const matchedId of matchedIds) {
          const ancestorIds = normalizedMap.get(matchedId)!;
          await exec
            .updateTable(AppTableName)
            .set({ ancestor_ids: JSON.stringify(ancestorIds) })
            .where('_id', '=', matchedId)
            .limit(1)
            .execute();
        }

        await exec.deleteFrom(AppAncestorTableName).where('app_id', 'in', matchedIds).execute();
        const ancestorRows: Array<{
          app_id: string;
          team_id: string;
          type: string;
          ancestor_id: string;
          depth: number;
        }> = [];
        for (const matchedId of matchedIds) {
          const uniqueAncestors = toUniqueEntityIds(normalizedMap.get(matchedId)!);
          uniqueAncestors.forEach((ancestorId, depth) => {
            ancestorRows.push({
              app_id: matchedId,
              team_id: normalizedTeamId,
              type,
              ancestor_id: ancestorId,
              depth
            });
          });
        }
        if (ancestorRows.length > 0) {
          await this.insertChunked({
            table: AppAncestorTableName,
            chunkSize: APP_SUBTABLE_INSERT_CHUNK_SIZE,
            rows: ancestorRows,
            tx: activeTx
          });
        }
      }
    });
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
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }
    let query = executor
      .updateTable(AppTableName)
      .set({ inherit_permission: inheritPermission ? 1 : 0 })
      .where('_id', '=', normalizedId);
    if (teamId !== undefined) {
      const normalizedTeamId = this.tryNormalizeId(teamId);
      if (normalizedTeamId === null) {
        return false;
      }
      query = query.where('team_id', '=', normalizedTeamId);
    }
    const res = await query.limit(1).executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async touchUpdateTimeById({
    id,
    updateTime,
    tx
  }: { id: string; updateTime?: Date } & DbWriteOptions): Promise<{
    _id: string;
    parentId: string | null;
  } | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const nextTime = updateTime ?? new Date();

    return writeTx.run(async (exec) => {
      const locked = await exec
        .selectFrom(AppTableName)
        .select(PARENT_LINK_COLUMNS)
        .where('_id', '=', normalizedId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) {
        return null;
      }
      await exec
        .updateTable(AppTableName)
        .set({ update_time: nextTime, update_time_is_null: 0 })
        .where('_id', '=', normalizedId)
        .limit(1)
        .execute();
      return this.parseRow(
        { _id: locked._id, parentId: locked.parent_id },
        AppParentLinkReadSchema
      );
    });
  }

  async updatePublishedVersionOnPublish({
    tx,
    ...input
  }: PublishAppStateWriteInput & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = PublishAppStateWriteSchema.parse(input);

    return writeTx.run(async (exec, activeTx) => {
      const locked = await exec
        .selectFrom(AppTableName)
        .select(['_id', 'plugin_data_json'])
        .where('_id', '=', parsed.id)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) {
        return false;
      }

      const nextModelIssuesJson =
        parsed.modelIssues === undefined
          ? undefined
          : parsed.modelIssues.length > 0
            ? JSON.stringify(parsed.modelIssues)
            : null;

      await exec
        .updateTable(AppTableName)
        .set({
          update_time: parsed.updateTime,
          update_time_is_null: 0,
          version: parsed.version,
          plugin_data_json: mergePluginDataNodeVersion(
            locked.plugin_data_json,
            parsed.nodeVersionId
          ),
          ...(parsed.publishedVersionId !== undefined
            ? { published_version_id: parsed.publishedVersionId }
            : {}),
          ...(parsed.clearScheduledTrigger
            ? { scheduled_trigger_config_json: null, scheduled_trigger_next_time: null }
            : {
                ...(parsed.scheduledTriggerConfig !== undefined
                  ? { scheduled_trigger_config_json: JSON.stringify(parsed.scheduledTriggerConfig) }
                  : {}),
                ...(parsed.scheduledTriggerNextTime !== undefined
                  ? { scheduled_trigger_next_time: parsed.scheduledTriggerNextTime }
                  : {})
              }),
          ...(nextModelIssuesJson !== undefined ? { model_issues_json: nextModelIssuesJson } : {})
        })
        .where('_id', '=', parsed.id)
        .limit(1)
        .execute();

      if (parsed.modelIssues !== undefined) {
        await this.replaceModelIssueRows({
          executor: exec,
          appId: parsed.id,
          modelIssues: parsed.modelIssues,
          activeTx
        });
      }
      return true;
    });
  }

  async casUpdatePublishedVersionPointer({
    teamId,
    appId,
    expectedVersionId,
    newVersionId,
    updateTime,
    modelIssues,
    tx
  }: {
    teamId: string;
    appId: string;
    expectedVersionId: string;
    newVersionId: string;
    updateTime: Date;
    modelIssues?: AppModelIssue[];
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    const normalizedExpectedVersionId = this.tryNormalizeId(expectedVersionId);
    const normalizedNewVersionId = this.tryNormalizeId(newVersionId);
    if (
      normalizedTeamId === null ||
      normalizedAppId === null ||
      normalizedExpectedVersionId === null ||
      normalizedNewVersionId === null
    ) {
      return false;
    }

    return writeTx.run(async (exec, activeTx) => {
      const locked = await exec
        .selectFrom(AppTableName)
        .select([
          '_id',
          'published_version_id',
          'update_time',
          'update_time_is_null',
          'plugin_data_json',
          'model_issues_json'
        ])
        .where('_id', '=', normalizedAppId)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .where('published_version_id', '=', normalizedExpectedVersionId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) {
        return false;
      }

      const nextPluginDataJson = mergePluginDataNodeVersion(
        locked.plugin_data_json,
        normalizedNewVersionId
      );
      const prevPluginData = parseOceanBaseJsonColumn(locked.plugin_data_json);
      const prevNodeVersion = isPlainRecord(prevPluginData)
        ? prevPluginData.nodeVersion
        : undefined;
      const prevIssuesRaw = parseOceanBaseJsonColumn(locked.model_issues_json);
      const issuesChanged =
        modelIssues !== undefined && !areModelIssueListsEqual(prevIssuesRaw, modelIssues);
      const modified =
        locked.published_version_id !== normalizedNewVersionId ||
        locked.update_time_is_null !== 0 ||
        !areDatesEqual(locked.update_time, updateTime) ||
        prevNodeVersion !== normalizedNewVersionId ||
        issuesChanged;

      await exec
        .updateTable(AppTableName)
        .set({
          published_version_id: normalizedNewVersionId,
          update_time: updateTime,
          update_time_is_null: 0,
          plugin_data_json: nextPluginDataJson,
          ...(modelIssues !== undefined
            ? { model_issues_json: modelIssues.length > 0 ? JSON.stringify(modelIssues) : null }
            : {})
        })
        .where('_id', '=', normalizedAppId)
        .limit(1)
        .execute();

      if (modelIssues !== undefined) {
        await this.replaceModelIssueRows({
          executor: exec,
          appId: normalizedAppId,
          modelIssues,
          activeTx
        });
      }
      return modified;
    });
  }

  async casTouchUpdateTimeForPublishedVersion({
    teamId,
    appId,
    expectedVersionId,
    nextUpdateTime,
    modelIssues,
    tx
  }: {
    teamId: string;
    appId: string;
    expectedVersionId: string;
    nextUpdateTime: Date;
    modelIssues?: AppModelIssue[];
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    const normalizedExpectedVersionId = this.tryNormalizeId(expectedVersionId);
    if (
      normalizedTeamId === null ||
      normalizedAppId === null ||
      normalizedExpectedVersionId === null
    ) {
      return false;
    }

    return writeTx.run(async (exec, activeTx) => {
      const locked = await exec
        .selectFrom(AppTableName)
        .select(['_id', 'update_time', 'update_time_is_null', 'model_issues_json'])
        .where('_id', '=', normalizedAppId)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .where('published_version_id', '=', normalizedExpectedVersionId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) {
        return false;
      }

      const prevIssuesRaw = parseOceanBaseJsonColumn(locked.model_issues_json);
      const issuesChanged =
        modelIssues !== undefined && !areModelIssueListsEqual(prevIssuesRaw, modelIssues);
      const modified =
        locked.update_time_is_null !== 0 ||
        !areDatesEqual(locked.update_time, nextUpdateTime) ||
        issuesChanged;

      await exec
        .updateTable(AppTableName)
        .set({
          update_time: nextUpdateTime,
          update_time_is_null: 0,
          ...(modelIssues !== undefined
            ? { model_issues_json: modelIssues.length > 0 ? JSON.stringify(modelIssues) : null }
            : {})
        })
        .where('_id', '=', normalizedAppId)
        .limit(1)
        .execute();

      if (modelIssues !== undefined) {
        await this.replaceModelIssueRows({
          executor: exec,
          appId: normalizedAppId,
          modelIssues,
          activeTx
        });
      }
      return modified;
    });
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
    const executor = this.db(tx);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return false;
    }

    let query = executor.updateTable(AppTableName).where('_id', '=', normalizedAppId);
    if (expectedPublishedVersionId !== undefined) {
      const normalizedExpected = this.tryNormalizeId(expectedPublishedVersionId);
      if (normalizedExpected === null) {
        return false;
      }
      query = query.where('published_version_id', '=', normalizedExpected);
    } else {
      query = query.where('published_version_id', 'is', null);
    }

    let normalizedRepair: string | undefined;
    if (repairPublishedVersionId !== undefined) {
      const parsed = this.tryNormalizeId(repairPublishedVersionId);
      if (parsed === null) {
        return false;
      }
      normalizedRepair = parsed;
    }

    const res = await query
      .set({
        update_time: updateTime,
        update_time_is_null: 0,
        ...(normalizedRepair !== undefined ? { published_version_id: normalizedRepair } : {})
      })
      .limit(1)
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) === 1;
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
    const executor = this.db(tx);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return false;
    }
    const normalizedExpectedVersionId =
      expectedPublishedVersionId !== undefined
        ? this.tryNormalizeId(expectedPublishedVersionId)
        : null;
    if (expectedPublishedVersionId !== undefined && normalizedExpectedVersionId === null) {
      return false;
    }

    let query = executor
      .updateTable(AppTableName)
      .set({ scheduled_trigger_next_time: nextTime })
      .where('_id', '=', normalizedAppId);

    query =
      normalizedExpectedVersionId !== null
        ? query.where('published_version_id', '=', normalizedExpectedVersionId)
        : query.where('published_version_id', 'is', null);
    query =
      expectedNextTime !== undefined
        ? query.where('scheduled_trigger_next_time', '=', expectedNextTime)
        : query.where('scheduled_trigger_next_time', 'is', null);
    query =
      nextTime !== null
        ? query.where((eb) =>
            eb.or([
              eb('scheduled_trigger_next_time', 'is', null),
              eb('scheduled_trigger_next_time', '!=', nextTime)
            ])
          )
        : query.where('scheduled_trigger_next_time', 'is not', null);

    const res = await query.limit(1).executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) === 1;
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
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedTeamId === null || normalizedAppId === null) {
      return;
    }

    if (isPinned) {
      await executor
        .updateTable(AppTableName)
        .set({
          is_pinned: 1,
          pinned_at: pinnedAt ?? new Date()
        })
        .where('_id', '=', normalizedAppId)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .where((eb) => eb.or([eb('is_pinned', 'is', null), eb('is_pinned', '!=', 1)]))
        .limit(1)
        .execute();
      return;
    }

    await executor
      .updateTable(AppTableName)
      .set({ is_pinned: 0, pinned_at: null })
      .where('_id', '=', normalizedAppId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .limit(1)
      .execute();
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
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || uniqueAppIds.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueAppIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .updateTable(AppTableName)
        .set({ favourite: favourite === true ? 1 : null })
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk);
      query =
        favourite === true
          ? query.where((eb) => eb.or([eb('favourite', 'is', null), eb('favourite', '!=', 1)]))
          : query.where('favourite', 'is not', null);
      const res = await query.executeTakeFirst();
      modified += Number(res.numUpdatedRows ?? 0n);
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
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return;
    }

    const uniqueRemoveIds = toUniqueEntityIds(removeIds);
    const uniqueAddIds = toUniqueEntityIds(addIds);
    if (uniqueRemoveIds.length === 0 && uniqueAddIds.length === 0) {
      return;
    }

    await writeTx.run(async (exec) => {
      for (const chunk of this.chunkBatch(uniqueRemoveIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        await exec
          .updateTable(AppTableName)
          .set({ quick: 0 })
          .where('team_id', '=', normalizedTeamId)
          .where('_id', 'in', chunk)
          .execute();
      }
      for (const chunk of this.chunkBatch(uniqueAddIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        await exec
          .updateTable(AppTableName)
          .set({ quick: 1 })
          .where('team_id', '=', normalizedTeamId)
          .where('_id', 'in', chunk)
          .execute();
      }
    });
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
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedFromTmbId = this.tryNormalizeId(fromTmbId);
    const normalizedToTmbId = this.tryNormalizeId(toTmbId);
    if (
      normalizedId === null ||
      normalizedTeamId === null ||
      normalizedFromTmbId === null ||
      normalizedToTmbId === null
    ) {
      return false;
    }

    const res = await executor
      .updateTable(AppTableName)
      .set({
        tmb_id: normalizedToTmbId,
        inherit_permission: 0
      })
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedFromTmbId)
      .limit(1)
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) === 1;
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
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedFromTmbId = this.tryNormalizeId(fromTmbId);
    const normalizedToTmbId = this.tryNormalizeId(toTmbId);
    if (normalizedTeamId === null || normalizedFromTmbId === null || normalizedToTmbId === null) {
      return 0;
    }
    if (normalizedFromTmbId === normalizedToTmbId) {
      return 0;
    }

    if (appIds === undefined) {
      const res = await executor
        .updateTable(AppTableName)
        .set({ tmb_id: normalizedToTmbId })
        .where('team_id', '=', normalizedTeamId)
        .where('tmb_id', '=', normalizedFromTmbId)
        .executeTakeFirst();
      return Number(res.numUpdatedRows ?? 0n);
    }

    const uniqueAppIds = toUniqueEntityIds(appIds);
    if (uniqueAppIds.length === 0) {
      return 0;
    }
    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueAppIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const res = await executor
        .updateTable(AppTableName)
        .set({ tmb_id: normalizedToTmbId })
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .where('tmb_id', '=', normalizedFromTmbId)
        .executeTakeFirst();
      modified += Number(res.numUpdatedRows ?? 0n);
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
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    if (appIds === undefined) {
      const res = await executor
        .updateTable(AppTableName)
        .set({ delete_time: deleteTime })
        .where('team_id', '=', normalizedTeamId)
        .where((eb) => eb.or([eb('delete_time', 'is', null), eb('delete_time', '!=', deleteTime)]))
        .executeTakeFirst();
      return Number(res.numUpdatedRows ?? 0n);
    }

    const uniqueAppIds = toUniqueEntityIds(appIds);
    if (uniqueAppIds.length === 0) {
      return 0;
    }
    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueAppIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const res = await executor
        .updateTable(AppTableName)
        .set({ delete_time: deleteTime })
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .where((eb) => eb.or([eb('delete_time', 'is', null), eb('delete_time', '!=', deleteTime)]))
        .executeTakeFirst();
      modified += Number(res.numUpdatedRows ?? 0n);
    }
    return modified;
  }

  async deleteById({ id, tx }: { id: string } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    return writeTx.run(async (exec) => {
      await exec.deleteFrom(AppAncestorTableName).where('app_id', '=', normalizedId).execute();
      await exec.deleteFrom(AppModelIssueTableName).where('app_id', '=', normalizedId).execute();
      const res = await exec
        .deleteFrom(AppTableName)
        .where('_id', '=', normalizedId)
        .limit(1)
        .executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n) === 1;
    });
  }
}
