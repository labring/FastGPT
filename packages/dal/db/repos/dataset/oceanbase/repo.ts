import { createHash } from 'node:crypto';
import {
  sql,
  type Expression,
  type ExpressionBuilder,
  type Kysely,
  type RawBuilder,
  type SelectQueryBuilder,
  type SqlBool
} from 'kysely';
import {
  createEntityId,
  EntityIdStringSchema,
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { DatasetModelIssueSchema } from '@fastgpt/global/core/ai/model/issue';
import { DatasetTypeEnum, datasetSyncIntervalMs } from '@fastgpt/global/core/dataset/constants';
import {
  chunkOceanBaseByParamBudget,
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  escapeOceanBaseLikePattern,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  parseOceanBaseTinyIntBoolean,
  pushBoundedTopK,
  sqlLikeWithEscape,
  sqlOceanBaseBinary,
  sqlOceanBaseJson,
  sqlOceanBaseNullableUtf8Bin,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import {
  clampQueryOffset,
  isQueryOffsetOutOfRange,
  omitUndefinedFields,
  PersistedDateSchema,
  resolveEntityIdScope
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  CollectionPermissionTaskRowSchema,
  CollectionPermissionTaskSchema,
  CreateDatasetWriteSchema,
  DatasetAccessibleCardReadSchema,
  DatasetAdminListItemReadSchema,
  DatasetApiServerReadSchema,
  DatasetAuditDisplayReadSchema,
  DatasetCollectionPermissionFlagReadSchema,
  DatasetCollectionPermissionMetaReadSchema,
  DatasetCollectionPermissionStateReadSchema,
  DatasetDeleteNodeReadSchema,
  DatasetDeleteStateReadSchema,
  DatasetDetailRefReadSchema,
  DatasetEmbeddingSwitchReadSchema,
  DatasetFolderHierarchyNodeReadSchema,
  DatasetFolderPathNodeReadSchema,
  DatasetIdParentReadSchema,
  DatasetIdReadSchema,
  DatasetIndexModelRefReadSchema,
  DatasetListItemReadSchema,
  DatasetModelIssueCandidateReadSchema,
  DatasetModelIssueListWriteSchema,
  DatasetNameReadSchema,
  DatasetParentLinkReadSchema,
  DatasetPermissionLockReadSchema,
  DatasetPermissionSyncContextReadSchema,
  DatasetPermissionSyncTargetReadSchema,
  DatasetPermissionUpdateLockReadSchema,
  DatasetReadSchema,
  DatasetRebuildRowSchema,
  DatasetRebuildTaskSchema,
  DatasetSearchTargetReadSchema,
  DatasetSummaryReadSchema,
  DatasetSyncScheduleReadSchema,
  DatasetSyncScopeReadSchema,
  DatasetTransferItemReadSchema,
  DatasetTreeNodeReadSchema,
  DatasetTypeApiServerReadSchema,
  DatasetVectorDataRowReadSchema,
  DatasetVectorIndexFieldSchema,
  DatasetVectorIndexStateWriteSchema,
  UpdateDatasetConfigWriteSchema,
  type CollectionPermissionTaskRow,
  type CreateDatasetWriteInput,
  type DatasetAccessibleCardDTO,
  type DatasetAccessScope,
  type DatasetAdminListItemDTO,
  type DatasetApiServerDTO,
  type DatasetAuditDisplayDTO,
  type DatasetCollectionPermissionFlagDTO,
  type DatasetCollectionPermissionMetaDTO,
  type DatasetCollectionPermissionStateDTO,
  type DatasetDetailRefDTO,
  type DatasetDTO,
  type DatasetEmbeddingSwitchDTO,
  type DatasetFolderHierarchyNodeDTO,
  type DatasetFolderPathNodeDTO,
  type DatasetIdParentDTO,
  type DatasetIndexModelRefDTO,
  type DatasetListItemDTO,
  type DatasetListParentScope,
  type DatasetListSort,
  type DatasetModelIssueCandidateDTO,
  type DatasetModelIssueScanRowDTO,
  type DatasetModelReferenceSlotRowDTO,
  type DatasetModelReplacementRowDTO,
  type DatasetModelSlotExpectedState,
  type DatasetNameDTO,
  type DatasetParentLinkDTO,
  type DatasetPermissionLockDTO,
  type DatasetPermissionSyncContextDTO,
  type DatasetPermissionSyncTargetDTO,
  type DatasetPermissionUpdateLockDTO,
  type DatasetRepository,
  type DatasetSearchTargetDTO,
  type DatasetSubtreeNodeView,
  type DatasetSubtreeNodeViewMap,
  type DatasetSummaryDTO,
  type DatasetSyncScopeDTO,
  type DatasetTransferItemDTO,
  type DatasetTreeNodeDTO,
  type DatasetTypeApiServerDTO,
  type DatasetVectorDataRowDTO,
  type DatasetVectorIndexField,
  type DatasetVectorIndexState,
  type UpdateDatasetConfigWriteInput
} from '../repo.type';
import {
  DatasetAncestorTableName,
  DatasetTableName,
  type DatasetDatabase,
  type DatasetSelectableRow
} from './table';

const DATASET_TYPE_VALUES = new Set<string>(Object.values(DatasetTypeEnum));
const MODEL_SCAN_BATCH_SIZE = 200;
const DELETION_ROOT_BATCH_SIZE = 100;
const AUTO_SYNC_BATCH_SIZE = 200;
const PERMISSION_TASK_BATCH_SIZE = 50;
const REBUILD_TASK_BATCH_SIZE = 50;

/** 仅透出文档权限切换方向，绝不在普通 DTO 中暴露任务进度或待生效外部配置。 */
const mapCollectionPermissionTaskDirection = (
  enable: number | null | undefined
): { enable: boolean } | undefined => {
  const parsed = parseOceanBaseTinyIntBoolean(enable);
  return typeof parsed === 'boolean' ? { enable: parsed } : undefined;
};

const FULL_SELECT_COLUMNS = [
  '_id',
  'parent_id',
  'ancestor_ids_json',
  'user_id',
  'team_id',
  'tmb_id',
  'type',
  'avatar',
  'name',
  'intro',
  'create_time',
  'update_time',
  'vector_model',
  'vector_model_id',
  'agent_model',
  'agent_model_id',
  'vlm_model',
  'vlm_model_id',
  'website_config_json',
  'website_rebuild_pending',
  'chunk_settings_json',
  'sangfor_file_parse_config_json',
  'inherit_permission',
  'collection_permission_enabled',
  'collection_permission_task_enable',
  'vector_data_json',
  'api_dataset_server_json',
  'external_dataset_config_json',
  'delete_time',
  'auto_sync',
  'sync_all',
  'external_read_url',
  'default_permission',
  'api_server_json',
  'feishu_server_json',
  'yuque_server_json',
  'dingtalk_server_json'
] as const;

const LIST_ITEM_COLUMNS = [
  '_id',
  'parent_id',
  'team_id',
  'tmb_id',
  'avatar',
  'name',
  'intro',
  'type',
  'vector_model_id',
  'agent_model_id',
  'vlm_model_id',
  'vector_model',
  'agent_model',
  'vlm_model',
  'inherit_permission',
  'create_time',
  'update_time',
  'api_dataset_server_json',
  'external_dataset_config_json'
] as const;

const MODEL_ISSUE_CANDIDATE_COLUMNS = [
  '_id',
  'tmb_id',
  'name',
  'avatar',
  'type',
  'parent_id',
  'inherit_permission',
  'update_time',
  'api_dataset_server_json',
  'model_issues_json'
] as const;

const MODEL_REF_COLUMNS = ['_id', 'agent_model_id', 'vlm_model_id', 'vector_model_id'] as const;
const MODEL_REPLACEMENT_COLUMNS = [...MODEL_REF_COLUMNS, 'name', 'avatar', 'type'] as const;
const MODEL_ISSUE_SCAN_COLUMNS = [...MODEL_REF_COLUMNS, 'team_id', 'model_issues_json'] as const;

const PERMISSION_UPDATE_LOCK_COLUMNS = [
  '_id',
  'type',
  'agent_model_id',
  'vlm_model_id',
  'vector_model_id',
  'chunk_settings_json',
  'collection_permission_enabled',
  'collection_permission_task_enable',
  'api_dataset_server_json',
  'external_dataset_config_json'
] as const;

const COLLECTION_PERMISSION_STATE_COLUMNS = [
  '_id',
  'parent_id',
  'type',
  'inherit_permission',
  'api_dataset_server_json'
] as const;

const SEARCH_TARGET_COLUMNS = [
  '_id',
  'team_id',
  'name',
  'type',
  'vector_model_id',
  'vector_model',
  'vlm_model_id',
  'vlm_model',
  'external_dataset_config_json'
] as const;

const EMBEDDING_SWITCH_WITH_LEGACY_COLUMNS = [
  '_id',
  'name',
  'avatar',
  'type',
  'agent_model_id',
  'vector_model_id',
  'vector_model',
  'vlm_model_id',
  'vlm_model',
  'external_dataset_config_json'
] as const;

const EMBEDDING_SWITCH_BATCH_COLUMNS = [
  '_id',
  'name',
  'avatar',
  'type',
  'agent_model_id',
  'vector_model_id',
  'vlm_model_id'
] as const;

const parseOptionalJson = (raw: unknown): unknown => {
  const parsed = parseOceanBaseJsonColumn(raw);
  return parsed === null || parsed === undefined ? undefined : parsed;
};

/** 列表投影仅提取 pluginId，不透出加密密钥或其他配置字段（与 Mongo `'externalDatasetConfig.pluginId': 1` 1:1 对齐）。 */
const extractExternalPluginIdOnly = (raw: unknown): Record<string, unknown> | undefined => {
  const parsed = parseOptionalJson(raw);
  if (parsed === undefined) {
    return undefined;
  }
  if (!isPlainRecord(parsed)) {
    return undefined;
  }
  return 'pluginId' in parsed ? { pluginId: parsed.pluginId } : {};
};

const computeExternalPluginIdHash = (pluginId: string | undefined): string | null =>
  typeof pluginId === 'string' && pluginId.length > 0
    ? createHash('sha256').update(pluginId, 'utf8').digest('hex')
    : null;

const parseRebuildTaskObject = (raw: unknown): Record<string, unknown> => {
  const parsed = parseOptionalJson(raw);
  return isPlainRecord(parsed) ? parsed : {};
};

const parseVectorDataDate = (raw: unknown): unknown => {
  if (typeof raw === 'string') {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? raw : d;
  }
  return raw;
};

const mapVectorDataColumn = (raw: unknown): unknown => {
  const parsed = parseOptionalJson(raw);
  if (parsed === undefined || !isPlainRecord(parsed)) {
    return parsed;
  }
  return {
    ...parsed,
    ...(parsed.pgIndexCheckedAt !== undefined
      ? { pgIndexCheckedAt: parseVectorDataDate(parsed.pgIndexCheckedAt) }
      : {}),
    ...(parsed.openGaussIndexCheckedAt !== undefined
      ? { openGaussIndexCheckedAt: parseVectorDataDate(parsed.openGaussIndexCheckedAt) }
      : {})
  };
};

const serializeVectorData = (data: Record<string, unknown>): RawBuilder<string> => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return sqlOceanBaseJson(out);
};

const serializeJsonOrNull = (value: unknown): RawBuilder<string> | null =>
  value === undefined ? null : sqlOceanBaseJson(value);

/** 递归合并 `apiDatasetServerPatch` 叶路径非空值，保留未提交的兄弟敏感凭据字段（与 Mongo 点路径 `$set` 1:1 对齐）。 */
const applyNestedServerPatch = (
  base: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> => {
  const target: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (isPlainRecord(value)) {
      const existing = target[key];
      const existingObj = isPlainRecord(existing) ? existing : {};
      target[key] = applyNestedServerPatch(existingObj, value);
      continue;
    }
    target[key] = value;
  }
  return target;
};

const toModelSlotState = (
  raw: string | null
): { value?: string; cas: DatasetModelSlotExpectedState } =>
  raw === null ? { cas: { kind: 'missing' } } : { value: raw, cas: { kind: 'string', value: raw } };

const toModelReferenceSlotRow = (raw: {
  _id: string;
  vector_model_id: string | null;
  agent_model_id: string | null;
  vlm_model_id: string | null;
}): DatasetModelReferenceSlotRowDTO | null => {
  if (!isValidEntityId(raw._id)) {
    return null;
  }
  const vectorSlot = toModelSlotState(raw.vector_model_id);
  const agentSlot = toModelSlotState(raw.agent_model_id);
  const vlmSlot = toModelSlotState(raw.vlm_model_id);

  return {
    _id: normalizeEntityId(raw._id),
    ...(vectorSlot.value !== undefined ? { vectorModelId: vectorSlot.value } : {}),
    ...(agentSlot.value !== undefined ? { agentModelId: agentSlot.value } : {}),
    ...(vlmSlot.value !== undefined ? { vlmModelId: vlmSlot.value } : {}),
    vectorModelIdCas: vectorSlot.cas,
    agentModelIdCas: agentSlot.cas,
    vlmModelIdCas: vlmSlot.cas
  };
};

const toModelReplacementRow = (raw: {
  _id: string;
  vector_model_id: string | null;
  agent_model_id: string | null;
  vlm_model_id: string | null;
  name: string;
  avatar: string | null;
  type: string;
}): DatasetModelReplacementRowDTO | null => {
  const base = toModelReferenceSlotRow(raw);
  if (!base) {
    return null;
  }
  const typeStr = DATASET_TYPE_VALUES.has(raw.type) ? (raw.type as DatasetTypeEnum) : undefined;
  return {
    ...base,
    name: raw.name,
    ...(raw.avatar !== null ? { avatar: raw.avatar } : {}),
    ...(typeStr !== undefined ? { type: typeStr } : {})
  };
};

const buildModelSlotCasSql = (
  column: 'agent_model_id' | 'vlm_model_id' | 'vector_model_id',
  state: DatasetModelSlotExpectedState
) => {
  switch (state.kind) {
    case 'missing':
      return sql<SqlBool>`${sql.ref(column)} IS NULL`;
    case 'string':
      // 使用字节绑定 + BINARY 精确比对，同时规避 PAD SPACE 尾随空格误匹配与 NO_BACKSLASH_ESCAPES 反斜杠翻倍。
      return sql<SqlBool>`CAST(${sql.ref(column)} AS BINARY) = ${sqlOceanBaseBinary(state.value)}`;
    case 'null':
    case 'entityId':
      // OceanBase 不存在独立于 missing 的 BSON null 或 ObjectId 存储形态，fail-closed 拒绝误匹配。
      return sql<SqlBool>`1 = 0`;
  }
};

// model_id_lower 生成列为 VARBINARY(2048)，按 UTF-8 Buffer 绑定以区分尾空格并免疫 NO_BACKSLASH_ESCAPES。
const normalizeLowerModelIds = (modelIds: readonly string[]): Buffer[] =>
  Array.from(new Set(modelIds.map((id) => id.toLowerCase()))).map((id) => Buffer.from(id, 'utf8'));

const intersectOptionalIds = (
  left: readonly string[] | undefined,
  right: readonly string[] | undefined
): string[] | undefined => {
  if (left === undefined) return right ? [...right] : undefined;
  if (right === undefined) return [...left];
  const rightSet = new Set(right);
  return left.filter((id) => rightSet.has(id));
};

type ResolvedActiveListFilter = {
  teamId: string;
  access: DatasetAccessScope;
  ownerTmbId: string | null;
  accessDatasetIds: string[] | null;
  types: DatasetTypeEnum[] | null;
  creatorTmbIds: string[] | null;
  parentMode:
    | { kind: 'any' }
    | { kind: 'root' }
    | { kind: 'parent'; parentId: string }
    | { kind: 'inFolders'; folderIds: string[]; includeRoot: boolean }
    | { kind: 'ids'; datasetIds: string[] };
  searchKey?: string;
};

type ActiveListPartition =
  | { kind: 'ids'; ids: string[] }
  | { kind: 'teamOwnerBase' }
  | { kind: 'teamOwnerGrantedIds'; ids: string[] }
  | { kind: 'root' }
  | { kind: 'folders'; ids: string[] }
  | { kind: 'creators'; ids: string[] }
  | { kind: 'all' };

type BudgetedActiveListPartitionPlan = {
  partitions: ActiveListPartition[];
  pushAccessInSql: boolean;
  pushCreatorsInSql: boolean;
  pushParentScopeInSql: boolean;
  needsAccessPostFilter: boolean;
  needsCreatorPostFilter: boolean;
  needsParentPostFilter: boolean;
  canExactCountInSql: boolean;
  accessIdSet: Set<string> | null;
  parentIdSet: Set<string> | null;
  folderIdSet: Set<string> | null;
  creatorSet: Set<string> | null;
};

type DatasetSortKeyRow = {
  _id: string;
  _uMs: number;
};

const compareDatasetListSortEntry = (
  a: DatasetSortKeyRow,
  b: DatasetSortKeyRow,
  sort?: DatasetListSort
): number => {
  if (sort === 'createTimeAsc') {
    return compareOceanBaseUtf8(a._id, b._id);
  }
  if (sort === 'createTimeDesc') {
    return compareOceanBaseUtf8(b._id, a._id);
  }
  if (a._uMs !== b._uMs) {
    return b._uMs < a._uMs ? -1 : 1;
  }
  return compareOceanBaseUtf8(b._id, a._id);
};

/** 知识库领域仓储的 OceanBase（4.3+ / SeekDB MySQL 兼容模式，`mysql2` + `Kysely`）策略实现。 */
export class OceanBaseDatasetRepository
  extends OceanBaseRepositoryBase<
    DatasetDatabase,
    typeof DatasetTableName,
    typeof DatasetReadSchema
  >
  implements DatasetRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: DatasetTableName,
      readSchema: DatasetReadSchema,
      runtime
    });
  }

  private mapFullRow(row: {
    _id: string;
    parent_id: string | null;
    ancestor_ids_json: unknown;
    user_id: string | null;
    team_id: string;
    tmb_id: string;
    type: string;
    avatar: string | null;
    name: string;
    intro: string | null;
    create_time: Date | null;
    update_time: Date | null;
    vector_model: string | null;
    vector_model_id: string | null;
    agent_model: string | null;
    agent_model_id: string | null;
    vlm_model: string | null;
    vlm_model_id: string | null;
    website_config_json: unknown;
    website_rebuild_pending: number | null;
    chunk_settings_json: unknown;
    sangfor_file_parse_config_json: unknown;
    inherit_permission: number | null;
    collection_permission_enabled: number | null;
    collection_permission_task_enable: number | null;
    vector_data_json: unknown;
    api_dataset_server_json: unknown;
    external_dataset_config_json: unknown;
    delete_time: Date | null;
    auto_sync: number | null;
    sync_all: number | null;
    external_read_url: string | null;
    default_permission: number | null;
    api_server_json: unknown;
    feishu_server_json: unknown;
    yuque_server_json: unknown;
    dingtalk_server_json: unknown;
  }) {
    return {
      _id: row._id,
      parentId: row.parent_id,
      ancestorIds: parseOptionalJson(row.ancestor_ids_json),
      userId: row.user_id,
      teamId: row.team_id,
      tmbId: row.tmb_id,
      type: row.type,
      avatar: row.avatar,
      name: row.name,
      intro: row.intro,
      createTime: row.create_time,
      updateTime: row.update_time,
      vectorModel: row.vector_model,
      vectorModelId: row.vector_model_id,
      agentModel: row.agent_model,
      agentModelId: row.agent_model_id,
      vlmModel: row.vlm_model,
      vlmModelId: row.vlm_model_id,
      websiteConfig: parseOptionalJson(row.website_config_json),
      websiteRebuildPending: parseOceanBaseTinyIntBoolean(row.website_rebuild_pending),
      chunkSettings: parseOptionalJson(row.chunk_settings_json),
      sangforFileParseConfig: parseOptionalJson(row.sangfor_file_parse_config_json),
      inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission),
      collectionPermissionEnabled: parseOceanBaseTinyIntBoolean(row.collection_permission_enabled),
      collectionPermissionTask: mapCollectionPermissionTaskDirection(
        row.collection_permission_task_enable
      ),
      vectorData: mapVectorDataColumn(row.vector_data_json),
      apiDatasetServer: parseOptionalJson(row.api_dataset_server_json),
      externalDatasetConfig: parseOptionalJson(row.external_dataset_config_json),
      deleteTime: row.delete_time,
      autoSync: parseOceanBaseTinyIntBoolean(row.auto_sync),
      syncAll: parseOceanBaseTinyIntBoolean(row.sync_all),
      externalReadUrl: row.external_read_url,
      defaultPermission: row.default_permission,
      apiServer: parseOptionalJson(row.api_server_json),
      feishuServer: parseOptionalJson(row.feishu_server_json),
      yuqueServer: parseOptionalJson(row.yuque_server_json),
      dingtalkServer: parseOptionalJson(row.dingtalk_server_json)
    };
  }

  private mapListItemRow(row: {
    _id: string;
    parent_id: string | null;
    team_id: string;
    tmb_id: string;
    avatar: string | null;
    name: string;
    intro: string | null;
    type: string;
    vector_model_id: string | null;
    agent_model_id: string | null;
    vlm_model_id: string | null;
    vector_model: string | null;
    agent_model: string | null;
    vlm_model: string | null;
    inherit_permission: number | null;
    create_time: Date | null;
    update_time: Date | null;
    api_dataset_server_json: unknown;
    external_dataset_config_json: unknown;
  }) {
    return {
      _id: row._id,
      parentId: row.parent_id,
      teamId: row.team_id,
      tmbId: row.tmb_id,
      avatar: row.avatar,
      name: row.name,
      intro: row.intro,
      type: row.type,
      vectorModelId: row.vector_model_id,
      agentModelId: row.agent_model_id,
      vlmModelId: row.vlm_model_id,
      vectorModel: row.vector_model,
      agentModel: row.agent_model,
      vlmModel: row.vlm_model,
      inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission),
      createTime: row.create_time,
      updateTime: row.update_time,
      apiDatasetServer: parseOptionalJson(row.api_dataset_server_json),
      externalDatasetConfig: extractExternalPluginIdOnly(row.external_dataset_config_json)
    };
  }

  private async replaceAncestorsForDataset({
    executor,
    tx,
    teamId,
    datasetId,
    ancestorIds
  }: {
    executor: Kysely<DatasetDatabase>;
    tx: DbSession;
    teamId: string;
    datasetId: string;
    ancestorIds: readonly string[];
  }): Promise<void> {
    await executor
      .deleteFrom(DatasetAncestorTableName)
      .where('dataset_id', '=', datasetId)
      .execute();
    if (ancestorIds.length === 0) {
      return;
    }
    const rows = ancestorIds.map((ancestorId, seq) => ({
      team_id: teamId,
      dataset_id: datasetId,
      ancestor_id: ancestorId,
      seq
    }));
    await this.insertChunked({
      table: DatasetAncestorTableName,
      rows,
      tx
    });
  }

  private resolveActiveListFilter({
    teamId,
    access,
    parentScope,
    types,
    creatorTmbIds,
    searchKey
  }: {
    teamId: string;
    access: DatasetAccessScope;
    parentScope: DatasetListParentScope;
    types?: readonly DatasetTypeEnum[];
    creatorTmbIds?: readonly string[];
    searchKey?: string;
  }): ResolvedActiveListFilter | null {
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }

    let ownerTmbId: string | null = null;
    let accessDatasetIds: string[] | null = null;
    if (access.kind === 'ids') {
      const validIds = toUniqueEntityIds(access.datasetIds);
      if (validIds.length === 0) {
        return null;
      }
      accessDatasetIds = validIds;
    } else if (access.kind === 'teamOwnerWithoutApiDataset') {
      ownerTmbId = this.tryNormalizeId(access.ownerTmbId);
      accessDatasetIds = toUniqueEntityIds(access.datasetIds);
    }

    let normalizedTypes: DatasetTypeEnum[] | null = null;
    if (types !== undefined) {
      if (types.length === 0) {
        return null;
      }
      normalizedTypes = Array.from(new Set(types));
    }

    let normalizedCreators: string[] | null = null;
    if (creatorTmbIds !== undefined) {
      const validCreators = toUniqueEntityIds(creatorTmbIds);
      if (validCreators.length === 0) {
        return null;
      }
      normalizedCreators = validCreators;
    }

    let parentMode: ResolvedActiveListFilter['parentMode'] = { kind: 'any' };
    if (parentScope.kind === 'exact') {
      if (parentScope.parentId === null) {
        parentMode = { kind: 'root' };
      } else {
        const parentId = this.tryNormalizeId(parentScope.parentId);
        if (parentId === null) {
          return null;
        }
        parentMode = { kind: 'parent', parentId };
      }
    } else if (parentScope.kind === 'inFolders') {
      const folderIds = toUniqueEntityIds(parentScope.folderIds);
      if (parentScope.includeRoot) {
        parentMode = { kind: 'inFolders', folderIds, includeRoot: true };
      } else {
        if (folderIds.length === 0) {
          return null;
        }
        parentMode = { kind: 'inFolders', folderIds, includeRoot: false };
      }
    } else if (parentScope.kind === 'ids') {
      const datasetIds = toUniqueEntityIds(parentScope.datasetIds);
      if (datasetIds.length === 0) {
        return null;
      }
      parentMode = { kind: 'ids', datasetIds };
    }

    // 若 access.kind==='ids' 与 parentScope.kind==='ids' 同时存在，提前在内存求交集缩减 SQL 参数预算。
    if (access.kind === 'ids' && parentMode.kind === 'ids') {
      const merged = intersectOptionalIds(accessDatasetIds ?? undefined, parentMode.datasetIds);
      if (!merged || merged.length === 0) {
        return null;
      }
      accessDatasetIds = merged;
      parentMode = { kind: 'any' };
    }

    return {
      teamId: normalizedTeamId,
      access,
      ownerTmbId,
      accessDatasetIds,
      types: normalizedTypes,
      creatorTmbIds: normalizedCreators,
      parentMode,
      ...(searchKey ? { searchKey } : {})
    };
  }

  private applyActiveListScalarPredicates<TOutput>(
    baseQuery: SelectQueryBuilder<DatasetDatabase, 'datasets', TOutput>,
    filter: ResolvedActiveListFilter,
    options: {
      includeAccessInSql: boolean;
      includeCreatorsInSql: boolean;
      includeParentScopeInSql: boolean;
    }
  ): SelectQueryBuilder<DatasetDatabase, 'datasets', TOutput> {
    let query = baseQuery.where('team_id', '=', filter.teamId).where('delete_time', 'is', null);

    if (options.includeAccessInSql) {
      if (filter.access.kind === 'ids' && filter.accessDatasetIds !== null) {
        query = query.where('_id', 'in', filter.accessDatasetIds);
      } else if (filter.access.kind === 'teamOwnerWithoutApiDataset') {
        const ownerTmbId = filter.ownerTmbId;
        const accessIds = filter.accessDatasetIds ?? [];
        query = query.where((eb: ExpressionBuilder<DatasetDatabase, 'datasets'>) => {
          const branches: Array<Expression<SqlBool>> = [
            sql<SqlBool>`(${sql.ref('api_dataset_server_json')} IS NULL OR JSON_TYPE(${sql.ref('api_dataset_server_json')}) = 'NULL')`
          ];
          if (ownerTmbId !== null) {
            branches.push(eb('tmb_id', '=', ownerTmbId));
          }
          if (accessIds.length > 0) {
            branches.push(eb('_id', 'in', accessIds));
          }
          return eb.or(branches);
        });
      }
    }

    if (options.includeParentScopeInSql && filter.parentMode.kind === 'ids') {
      query = query.where('_id', 'in', filter.parentMode.datasetIds);
    }

    if (filter.types !== null) {
      query =
        filter.types.length === 1
          ? query.where('type', '=', filter.types[0]!)
          : query.where('type', 'in', filter.types);
    }

    if (options.includeCreatorsInSql && filter.creatorTmbIds !== null) {
      query =
        filter.creatorTmbIds.length === 1
          ? query.where('tmb_id', '=', filter.creatorTmbIds[0]!)
          : query.where('tmb_id', 'in', filter.creatorTmbIds);
    }

    if (filter.parentMode.kind === 'root') {
      query = query.where('parent_id', 'is', null);
    } else if (filter.parentMode.kind === 'parent') {
      query = query.where('parent_id', '=', filter.parentMode.parentId);
    } else if (options.includeParentScopeInSql && filter.parentMode.kind === 'inFolders') {
      const { folderIds, includeRoot } = filter.parentMode;
      if (includeRoot) {
        query =
          folderIds.length > 0
            ? query.where((eb: ExpressionBuilder<DatasetDatabase, 'datasets'>) =>
                eb.or([eb('parent_id', 'is', null), eb('parent_id', 'in', folderIds)])
              )
            : query.where('parent_id', 'is', null);
      } else {
        query = query.where('parent_id', 'in', folderIds);
      }
    }

    if (filter.searchKey) {
      const pattern = `%${escapeOceanBaseLikePattern(filter.searchKey.toLowerCase())}%`;
      query = query.where((eb: ExpressionBuilder<DatasetDatabase, 'datasets'>) =>
        eb.or([
          sqlLikeWithEscape(sql`LOWER(${sql.ref('name')})`, pattern),
          sqlLikeWithEscape(sql`LOWER(COALESCE(${sql.ref('intro')}, ''))`, pattern)
        ])
      );
    }

    return query;
  }

  private applyActiveListFilter<TOutput>(
    baseQuery: SelectQueryBuilder<DatasetDatabase, 'datasets', TOutput>,
    filter: ResolvedActiveListFilter
  ): SelectQueryBuilder<DatasetDatabase, 'datasets', TOutput> {
    return this.applyActiveListScalarPredicates(baseQuery, filter, {
      includeAccessInSql: true,
      includeCreatorsInSql: true,
      includeParentScopeInSql: true
    });
  }

  private needsBudgetedActiveListResolution(filter: ResolvedActiveListFilter): boolean {
    const paramCount =
      (filter.accessDatasetIds?.length ?? 0) +
      (filter.creatorTmbIds?.length ?? 0) +
      (filter.parentMode.kind === 'inFolders' ? filter.parentMode.folderIds.length : 0) +
      (filter.parentMode.kind === 'ids' ? filter.parentMode.datasetIds.length : 0);
    return paramCount > DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 64;
  }

  private planBudgetedActiveListPartitions(
    filter: ResolvedActiveListFilter
  ): BudgetedActiveListPartitionPlan {
    const totalBudget = DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 64;
    const baseFixedParams =
      1 +
      (filter.types?.length ?? 0) +
      (filter.searchKey ? 2 : 0) +
      (filter.parentMode.kind === 'parent' ? 1 : 0) +
      1;
    const accessIdSet = filter.accessDatasetIds !== null ? new Set(filter.accessDatasetIds) : null;
    const parentIdSet =
      filter.parentMode.kind === 'ids' ? new Set(filter.parentMode.datasetIds) : null;
    const folderIdSet =
      filter.parentMode.kind === 'inFolders' ? new Set(filter.parentMode.folderIds) : null;
    const creatorSet = filter.creatorTmbIds !== null ? new Set(filter.creatorTmbIds) : null;

    const buildPlan = ({
      partitions,
      axis,
      maxPartParams
    }: {
      partitions: ActiveListPartition[];
      axis: 'access' | 'parent' | 'creators' | 'none';
      maxPartParams: number;
    }): BudgetedActiveListPartitionPlan => {
      let remaining = totalBudget - baseFixedParams - maxPartParams;
      let pushCreatorsInSql = false;
      if (axis !== 'creators') {
        const creatorCost = filter.creatorTmbIds?.length ?? 0;
        if (
          filter.creatorTmbIds === null ||
          (creatorCost <= DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE && creatorCost <= remaining)
        ) {
          pushCreatorsInSql = true;
          remaining -= creatorCost;
        }
      }
      let pushParentScopeInSql = false;
      if (axis !== 'parent') {
        if (filter.parentMode.kind === 'inFolders') {
          const folderCost = filter.parentMode.folderIds.length;
          if (folderCost <= DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE && folderCost <= remaining) {
            pushParentScopeInSql = true;
            remaining -= folderCost;
          }
        } else if (filter.parentMode.kind !== 'ids') {
          pushParentScopeInSql = true;
        }
      }
      let pushAccessInSql = false;
      if (axis !== 'access') {
        if (filter.access.kind === 'all') {
          pushAccessInSql = true;
        } else if (filter.access.kind === 'teamOwnerWithoutApiDataset') {
          const accessIdsLen = filter.accessDatasetIds?.length ?? 0;
          const accessCost = accessIdsLen + (filter.ownerTmbId !== null ? 1 : 0);
          if (accessIdsLen <= DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE && accessCost <= remaining) {
            pushAccessInSql = true;
          }
        }
      }
      const needsCreatorPostFilter =
        axis !== 'creators' && filter.creatorTmbIds !== null && !pushCreatorsInSql;
      const needsParentPostFilter =
        axis !== 'parent' && filter.parentMode.kind === 'inFolders' && !pushParentScopeInSql;
      const needsAccessPostFilter =
        axis !== 'access' && filter.access.kind !== 'all' && !pushAccessInSql;
      return {
        partitions,
        pushAccessInSql,
        pushCreatorsInSql,
        pushParentScopeInSql,
        needsAccessPostFilter,
        needsCreatorPostFilter,
        needsParentPostFilter,
        canExactCountInSql:
          !needsAccessPostFilter && !needsCreatorPostFilter && !needsParentPostFilter,
        accessIdSet,
        parentIdSet,
        folderIdSet,
        creatorSet
      };
    };

    if (filter.access.kind === 'ids' && filter.accessDatasetIds !== null) {
      return buildPlan({
        partitions: this.chunkBatch(
          filter.accessDatasetIds,
          DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
        ).map((ids) => ({ kind: 'ids', ids })),
        axis: 'access',
        maxPartParams: Math.min(filter.accessDatasetIds.length, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)
      });
    }

    if (filter.parentMode.kind === 'ids') {
      return buildPlan({
        partitions: this.chunkBatch(
          filter.parentMode.datasetIds,
          DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
        ).map((ids) => ({ kind: 'ids', ids })),
        axis: 'parent',
        maxPartParams: Math.min(
          filter.parentMode.datasetIds.length,
          DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
        )
      });
    }

    if (
      filter.access.kind === 'teamOwnerWithoutApiDataset' &&
      filter.accessDatasetIds !== null &&
      filter.accessDatasetIds.length > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
    ) {
      // 分区 A（普通库或所有者库）与各分区 B（非空 API 库且非所有者且 _id IN 互斥切片）严格互补互斥，无 UNKNOWN 漏洞。
      const partitions: ActiveListPartition[] = [
        { kind: 'teamOwnerBase' },
        ...this.chunkBatch(filter.accessDatasetIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE).map(
          (ids) => ({ kind: 'teamOwnerGrantedIds' as const, ids })
        )
      ];
      return buildPlan({
        partitions,
        axis: 'access',
        maxPartParams: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + (filter.ownerTmbId !== null ? 1 : 0)
      });
    }

    if (
      filter.parentMode.kind === 'inFolders' &&
      filter.parentMode.folderIds.length > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
    ) {
      const partitions: ActiveListPartition[] = [
        ...(filter.parentMode.includeRoot ? [{ kind: 'root' as const }] : []),
        ...this.chunkBatch(filter.parentMode.folderIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE).map(
          (ids) => ({ kind: 'folders' as const, ids })
        )
      ];
      return buildPlan({
        partitions,
        axis: 'parent',
        maxPartParams: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
      });
    }

    if (
      filter.creatorTmbIds !== null &&
      filter.creatorTmbIds.length > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
    ) {
      return buildPlan({
        partitions: this.chunkBatch(filter.creatorTmbIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE).map(
          (ids) => ({ kind: 'creators', ids })
        ),
        axis: 'creators',
        maxPartParams: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
      });
    }

    if (filter.creatorTmbIds !== null && filter.creatorTmbIds.length > 0) {
      return buildPlan({
        partitions: this.chunkBatch(filter.creatorTmbIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE).map(
          (ids) => ({ kind: 'creators', ids })
        ),
        axis: 'creators',
        maxPartParams: Math.min(filter.creatorTmbIds.length, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)
      });
    }

    return buildPlan({
      partitions: [{ kind: 'all' }],
      axis: 'none',
      maxPartParams: 0
    });
  }

  private applyActiveListPartition<TOutput>(
    baseQuery: SelectQueryBuilder<DatasetDatabase, 'datasets', TOutput>,
    filter: ResolvedActiveListFilter,
    plan: BudgetedActiveListPartitionPlan,
    partition: ActiveListPartition
  ): SelectQueryBuilder<DatasetDatabase, 'datasets', TOutput> {
    let query = this.applyActiveListScalarPredicates(baseQuery, filter, {
      includeAccessInSql: plan.pushAccessInSql,
      includeCreatorsInSql: plan.pushCreatorsInSql,
      includeParentScopeInSql: plan.pushParentScopeInSql
    });

    if (partition.kind === 'ids') {
      query = query.where('_id', 'in', partition.ids);
    } else if (partition.kind === 'teamOwnerBase') {
      query = query.where((eb) => {
        const branches: Array<Expression<SqlBool>> = [
          sql<SqlBool>`(${sql.ref('api_dataset_server_json')} IS NULL OR JSON_TYPE(${sql.ref('api_dataset_server_json')}) = 'NULL')`
        ];
        if (filter.ownerTmbId !== null) {
          branches.push(eb('tmb_id', '=', filter.ownerTmbId));
        }
        return eb.or(branches);
      });
    } else if (partition.kind === 'teamOwnerGrantedIds') {
      query = query
        .where(
          sql<SqlBool>`(${sql.ref('api_dataset_server_json')} IS NOT NULL AND JSON_TYPE(${sql.ref('api_dataset_server_json')}) != 'NULL')`
        )
        .where('_id', 'in', partition.ids);
      if (filter.ownerTmbId !== null) {
        query = query.where('tmb_id', '!=', filter.ownerTmbId);
      }
    } else if (partition.kind === 'root') {
      query = query.where('parent_id', 'is', null);
    } else if (partition.kind === 'folders') {
      query = query.where('parent_id', 'in', partition.ids);
    } else if (partition.kind === 'creators') {
      query = query.where('tmb_id', 'in', partition.ids);
    }
    return query;
  }

  private matchesActiveListPlanSnapshot(
    filter: ResolvedActiveListFilter,
    plan: BudgetedActiveListPartitionPlan,
    row: {
      _id: string;
      tmb_id?: string;
      parent_id?: string | null;
      api_dataset_server_json?: unknown;
    },
    options?: {
      recheckParent?: boolean;
      finalFetch?: boolean;
    }
  ): boolean {
    const finalFetch = options?.finalFetch === true;
    const checkCreators =
      plan.needsCreatorPostFilter ||
      (finalFetch && !plan.pushCreatorsInSql && filter.creatorTmbIds !== null);
    const checkAccess =
      plan.needsAccessPostFilter ||
      (finalFetch && !plan.pushAccessInSql && filter.access.kind !== 'all');
    const checkParent =
      plan.needsParentPostFilter ||
      options?.recheckParent === true ||
      (finalFetch && !plan.pushParentScopeInSql);

    if (checkCreators) {
      if (
        row.tmb_id === undefined ||
        plan.creatorSet === null ||
        !plan.creatorSet.has(row.tmb_id)
      ) {
        return false;
      }
    }
    if (checkAccess) {
      if (filter.access.kind === 'ids') {
        if (plan.accessIdSet === null || !plan.accessIdSet.has(row._id)) return false;
      } else if (filter.access.kind === 'teamOwnerWithoutApiDataset') {
        const isApiNull = parseOptionalJson(row.api_dataset_server_json) === undefined;
        const isOwner = filter.ownerTmbId !== null && row.tmb_id === filter.ownerTmbId;
        const isGranted = plan.accessIdSet !== null && plan.accessIdSet.has(row._id);
        if (!isApiNull && !isOwner && !isGranted) return false;
      }
    }
    if (checkParent) {
      if (filter.parentMode.kind === 'ids') {
        if (plan.parentIdSet === null || !plan.parentIdSet.has(row._id)) return false;
      } else if (filter.parentMode.kind === 'root') {
        if (row.parent_id !== null) return false;
      } else if (filter.parentMode.kind === 'parent') {
        if (row.parent_id !== filter.parentMode.parentId) return false;
      } else if (filter.parentMode.kind === 'inFolders') {
        const matchesRoot = filter.parentMode.includeRoot && row.parent_id === null;
        const matchesFolder =
          row.parent_id !== null &&
          row.parent_id !== undefined &&
          plan.folderIdSet !== null &&
          plan.folderIdSet.has(row.parent_id);
        if (!matchesRoot && !matchesFolder) return false;
      }
    }
    return true;
  }

  /** 按严格互斥分片 + `_id` 游标（LIMIT 500）分批读取，保障每条 SQL 有界且避免宽行全量驻留。 */
  private async forEachActiveListPartitionCursorBatch<TRow extends { _id: string }>(
    filter: ResolvedActiveListFilter,
    plan: BudgetedActiveListPartitionPlan,
    buildSelect: () => SelectQueryBuilder<DatasetDatabase, 'datasets', TRow>,
    onBatch: (rows: TRow[]) => void
  ): Promise<void> {
    for (const partition of plan.partitions) {
      if (partition.kind === 'ids' || partition.kind === 'teamOwnerGrantedIds') {
        // _id 为主键且分片 ≤ 500 条，单条 LIMIT 500 查询即可覆盖整个互斥分片。
        const rows = await this.applyActiveListPartition(buildSelect(), filter, plan, partition)
          .orderBy('_id', 'asc')
          .limit(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)
          .execute();
        if (rows.length > 0) {
          onBatch(rows);
        }
        continue;
      }

      let cursor: string | undefined;
      while (true) {
        let query = this.applyActiveListPartition(buildSelect(), filter, plan, partition)
          .orderBy('_id', 'asc')
          .limit(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE);
        if (cursor !== undefined) {
          query = query.where('_id', '>', cursor);
        }
        const rows = await query.execute();
        if (rows.length === 0) {
          break;
        }
        onBatch(rows);
        if (rows.length < DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
          break;
        }
        cursor = rows[rows.length - 1]!._id;
      }
    }
  }

  private sortListItems<TRow extends Pick<DatasetSelectableRow, '_id' | 'update_time'>>(
    rows: TRow[],
    sort?: DatasetListSort
  ): TRow[] {
    rows.sort((a, b) => {
      if (sort === 'createTimeAsc') {
        return compareOceanBaseUtf8(a._id, b._id);
      }
      if (sort === 'createTimeDesc') {
        return compareOceanBaseUtf8(b._id, a._id);
      }
      const aMs = a.update_time?.getTime() ?? Number.NEGATIVE_INFINITY;
      const bMs = b.update_time?.getTime() ?? Number.NEGATIVE_INFINITY;
      if (aMs !== bMs) {
        return bMs < aMs ? -1 : 1;
      }
      return compareOceanBaseUtf8(b._id, a._id);
    });
    return rows;
  }

  private applyListSort<
    TQuery extends { orderBy: (col: '_id' | 'update_time', dir: 'asc' | 'desc') => TQuery }
  >(query: TQuery, sort?: DatasetListSort): TQuery {
    if (sort === 'createTimeAsc') {
      return query.orderBy('_id', 'asc');
    }
    if (sort === 'createTimeDesc') {
      return query.orderBy('_id', 'desc');
    }
    return query.orderBy('update_time', 'desc').orderBy('_id', 'desc');
  }

  private async bumpVersionAndSelect<TResult>({
    datasetId,
    teamId,
    versionColumn,
    activeOnly,
    tx,
    selectAfter
  }: {
    datasetId: string;
    teamId: string;
    versionColumn: 'collection_permission_version' | 'sync_scope_version';
    activeOnly?: boolean;
    tx?: DbSession;
    selectAfter: (
      executor: Kysely<DatasetDatabase>,
      normalizedDatasetId: string,
      normalizedTeamId: string
    ) => Promise<TResult | null>;
  }): Promise<TResult | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedDatasetId === null || normalizedTeamId === null) {
      return null;
    }

    return writeTx.run(async (activeExecutor) => {
      let updateQuery = activeExecutor
        .updateTable(DatasetTableName)
        .set({
          [versionColumn]: sql`${sql.ref(versionColumn)} + 1`
        })
        .where('_id', '=', normalizedDatasetId)
        .where('team_id', '=', normalizedTeamId);
      if (activeOnly) {
        updateQuery = updateQuery.where('delete_time', 'is', null);
      }
      const res = await updateQuery.limit(1).executeTakeFirst();
      if ((res.numUpdatedRows ?? 0n) === 0n) {
        return null;
      }
      return selectAfter(activeExecutor, normalizedDatasetId, normalizedTeamId);
    });
  }

  async *iterateDeletionRoots(): AsyncGenerator<{ _id: string; teamId: string }> {
    const executor = this.readDb({ useReadReplica: false });
    let cursor: { deleteTime: Date; id: string } | undefined;
    while (true) {
      let query = executor
        .selectFrom(DatasetTableName)
        .select(['_id', 'team_id', 'parent_id', 'delete_time'])
        // 使用 is_deleted 生成列等值定位 fg_ds_del_id (is_deleted, delete_time, _id)，确保首屏与续页均走索引范围扫描。
        .where('is_deleted', '=', 1)
        .orderBy('delete_time', 'asc')
        .orderBy('_id', 'asc')
        .limit(DELETION_ROOT_BATCH_SIZE);

      if (cursor !== undefined) {
        const activeCursor = cursor;
        query = query
          .where('delete_time', '>=', activeCursor.deleteTime)
          .where((eb) =>
            eb.or([
              eb('delete_time', '>', activeCursor.deleteTime),
              eb.and([
                eb('delete_time', '=', activeCursor.deleteTime),
                eb('_id', '>', activeCursor.id)
              ])
            ])
          );
      }

      const rows = await query.execute();
      if (rows.length === 0) {
        break;
      }
      // 游标始终按本批实际扫描的最后一条原始行推进，避免整批均为已删子节点（吐出 0 条）时提前终止遍历。
      const lastRaw = rows[rows.length - 1]!;
      if (!(lastRaw.delete_time instanceof Date)) {
        break;
      }
      cursor = { deleteTime: lastRaw.delete_time, id: lastRaw._id };

      const parentIds = Array.from(
        new Set(
          rows
            .map((row) => row.parent_id)
            .filter((parentId): parentId is string => parentId !== null)
        )
      );
      const deletedParentTeamById = new Map<string, string>();
      if (parentIds.length > 0) {
        const parentRows = await executor
          .selectFrom(DatasetTableName)
          .select(['_id', 'team_id'])
          .where('_id', 'in', parentIds)
          // 故意使用 delete_time IS NOT NULL 而非 is_deleted = 1，防止 CBO 误选 fg_ds_del_id 而放弃 PRIMARY TABLE GET。
          .where('delete_time', 'is not', null)
          .execute();
        for (const parentRow of parentRows) {
          deletedParentTeamById.set(parentRow._id, parentRow.team_id);
        }
      }

      const rootRows = rows.filter(
        (row) => row.parent_id === null || deletedParentTeamById.get(row.parent_id) !== row.team_id
      );
      const parsed = this.parseList(
        rootRows.map((row) => ({ _id: row._id, teamId: row.team_id })),
        DatasetReadSchema.pick({ _id: true, teamId: true })
      );
      for (const row of parsed) {
        if (row.teamId) {
          yield { _id: row._id, teamId: row.teamId };
        }
      }
      if (rows.length < DELETION_ROOT_BATCH_SIZE) {
        break;
      }
    }
  }

  async findById({
    id,
    teamId,
    activeOnly = false,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId?: string;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<DatasetDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    let query = executor
      .selectFrom(DatasetTableName)
      .select(FULL_SELECT_COLUMNS)
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }
    if (activeOnly) {
      query = query.where('delete_time', 'is', null);
    }
    const row = await query.limit(1).executeTakeFirst();
    return row ? this.parseNullable(this.mapFullRow(row)) : null;
  }

  async existsActive({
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
      .selectFrom(DatasetTableName)
      .select(['_id'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  async findNameById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<DatasetNameDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    let query = executor
      .selectFrom(DatasetTableName)
      .select(['_id', 'name'])
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }
    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(row, DatasetNameReadSchema);
  }

  async listNamesByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<DatasetNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetNameDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(DatasetTableName)
        .select(['_id', 'name'])
        .where('_id', 'in', chunk);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const rows = await query.execute();
      results.push(...this.parseList(rows, DatasetNameReadSchema));
    }
    return results;
  }

  async listSummariesByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<DatasetSummaryDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetSummaryDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(DatasetTableName)
        .select(['_id', 'name', 'intro'])
        .where('_id', 'in', chunk);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const rows = await query.execute();
      results.push(...this.parseList(rows, DatasetSummaryReadSchema));
    }
    return results;
  }

  async findActiveDetailRefById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<DatasetDetailRefDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    let query = executor
      .selectFrom(DatasetTableName)
      .select(['_id', 'avatar', 'name', 'type', 'vector_model_id', 'vector_model'])
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }
    const row = await query.limit(1).executeTakeFirst();
    return row
      ? this.parseNullable(
          {
            _id: row._id,
            avatar: row.avatar,
            name: row.name,
            type: row.type,
            vectorModelId: row.vector_model_id,
            vectorModel: row.vector_model
          },
          DatasetDetailRefReadSchema
        )
      : null;
  }

  async findActiveSearchTargetById({
    datasetId,
    teamId,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    teamId: string;
  } & DbReadOptions): Promise<DatasetSearchTargetDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedDatasetId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetTableName)
      .select(SEARCH_TARGET_COLUMNS)
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return row
      ? this.parseNullable(
          {
            _id: row._id,
            teamId: row.team_id,
            name: row.name,
            type: row.type,
            vectorModelId: row.vector_model_id,
            vectorModel: row.vector_model,
            vlmModelId: row.vlm_model_id,
            vlmModel: row.vlm_model,
            externalDatasetConfig: parseOptionalJson(row.external_dataset_config_json)
          },
          DatasetSearchTargetReadSchema
        )
      : null;
  }

  async listActiveByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<DatasetDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(DatasetTableName)
        .select(FULL_SELECT_COLUMNS)
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const rows = await query.execute();
      results.push(...this.parseList(rows.map((row) => this.mapFullRow(row))));
    }
    return results;
  }

  async findActiveIdsByTeamAndIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetTableName)
        .select(['_id'])
        .where('_id', 'in', chunk)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .execute();
      results.push(...this.parseList(rows, DatasetIdReadSchema).map((row) => row._id));
    }
    return results;
  }

  async listActiveAccessibleCardsByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<
    DatasetAccessibleCardDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const rawRows: Array<{
      _id: string;
      name: string;
      intro: string | null;
      avatar: string | null;
      vector_model_id: string | null;
      vector_model: string | null;
      update_time: Date | null;
    }> = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetTableName)
        .select([
          '_id',
          'name',
          'intro',
          'avatar',
          'vector_model_id',
          'vector_model',
          'update_time'
        ])
        .where('_id', 'in', chunk)
        .where('team_id', '=', normalizedTeamId)
        .where('type', '!=', DatasetTypeEnum.folder)
        .where('delete_time', 'is', null)
        .orderBy('update_time', 'desc')
        .orderBy('_id', 'desc')
        .execute();
      rawRows.push(...rows);
    }
    if (validIds.length > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
      rawRows.sort((a, b) => {
        const aMs = a.update_time?.getTime() ?? Number.NEGATIVE_INFINITY;
        const bMs = b.update_time?.getTime() ?? Number.NEGATIVE_INFINITY;
        if (aMs !== bMs) {
          return bMs < aMs ? -1 : 1;
        }
        return compareOceanBaseUtf8(b._id, a._id);
      });
    }
    return this.parseList(
      rawRows.map((row) => ({
        _id: row._id,
        name: row.name,
        intro: row.intro,
        avatar: row.avatar,
        vectorModelId: row.vector_model_id,
        vectorModel: row.vector_model
      })),
      DatasetAccessibleCardReadSchema
    );
  }

  async listAuditDisplaysByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<
    DatasetAuditDisplayDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    // 严格校验 teamId：审计补查依赖异常分支保留原始快照，非法 teamId 绝不能静默返回 [] 导致误标 deleted: true。
    const validTeamId = EntityIdStringSchema.parse(teamId);
    const validIds = toUniqueEntityIds(ids);
    if (validIds.length === 0) {
      return [];
    }

    const results: DatasetAuditDisplayDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetTableName)
        .select(['_id', 'name', 'avatar', 'type', 'delete_time'])
        .where('team_id', '=', validTeamId)
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row._id,
            name: row.name,
            avatar: row.avatar,
            type: row.type,
            deleteTime: row.delete_time
          })),
          DatasetAuditDisplayReadSchema
        )
      );
    }
    return results;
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
      .selectFrom(DatasetTableName)
      .select(['_id'])
      .where('team_id', '=', normalizedTeamId)
      .execute();
    return this.parseList(rows, DatasetIdReadSchema).map((row) => row._id);
  }

  async listIdParentsByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<DatasetIdParentDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetTableName)
      .select(['_id', 'parent_id'])
      .where('team_id', '=', normalizedTeamId)
      .execute();
    // 团队删库根节点枚举必须逐行 Fail-Fast，防止静默丢行遗漏整棵子树清理。
    return rows.map((row) =>
      this.parseRow({ _id: row._id, parentId: row.parent_id }, DatasetIdParentReadSchema)
    );
  }

  async findParentLinkById({
    id,
    teamId,
    activeOnly = false,
    folderOnly = false,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    activeOnly?: boolean;
    folderOnly?: boolean;
  } & DbReadOptions): Promise<DatasetParentLinkDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    let query = executor
      .selectFrom(DatasetTableName)
      .select(['_id', 'parent_id', 'type'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId);
    if (activeOnly) {
      query = query.where('delete_time', 'is', null);
    }
    if (folderOnly) {
      query = query.where('type', '=', DatasetTypeEnum.folder);
    }
    const row = await query.limit(1).executeTakeFirst();
    return row
      ? this.parseNullable(
          { _id: row._id, parentId: row.parent_id, type: row.type },
          DatasetParentLinkReadSchema
        )
      : null;
  }

  async findFolderPathNodeById({
    id,
    teamId,
    activeOnly = false,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<DatasetFolderPathNodeDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    let query = executor
      .selectFrom(DatasetTableName)
      .select(['_id', 'parent_id', 'name'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('type', '=', DatasetTypeEnum.folder);
    if (activeOnly) {
      query = query.where('delete_time', 'is', null);
    }
    const row = await query.limit(1).executeTakeFirst();
    return row
      ? this.parseNullable(
          { _id: row._id, parentId: row.parent_id, name: row.name },
          DatasetFolderPathNodeReadSchema
        )
      : null;
  }

  async listParentLinksByParent({
    teamId,
    parentId,
    parentIds,
    activeOnly = false,
    folderOnly = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    parentId?: string | null;
    parentIds?: readonly string[];
    activeOnly?: boolean;
    folderOnly?: boolean;
  } & DbReadOptions): Promise<DatasetParentLinkDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const buildBase = () => {
      let q = executor
        .selectFrom(DatasetTableName)
        .select(['_id', 'parent_id', 'type'])
        .where('team_id', '=', normalizedTeamId);
      if (activeOnly) {
        q = q.where('delete_time', 'is', null);
      }
      if (folderOnly) {
        q = q.where('type', '=', DatasetTypeEnum.folder);
      }
      return q;
    };

    const mapLinkRows = (rows: Array<{ _id: string; parent_id: string | null; type: string }>) =>
      this.parseList(
        rows.map((row) => ({ _id: row._id, parentId: row.parent_id, type: row.type })),
        DatasetParentLinkReadSchema
      );

    if (parentId !== undefined && parentIds !== undefined) {
      if (parentId === null) {
        return [];
      }
      const intersection = resolveEntityIdScope({ singleId: parentId, multiIds: parentIds });
      if (intersection === null || intersection === undefined || intersection.length === 0) {
        return [];
      }
      return mapLinkRows(await buildBase().where('parent_id', '=', intersection[0]!).execute());
    }

    if (parentIds !== undefined) {
      const validParentIds = toUniqueEntityIds(parentIds);
      if (validParentIds.length === 0) {
        return [];
      }
      const results: DatasetParentLinkDTO[] = [];
      for (const chunk of this.chunkBatch(validParentIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        results.push(...mapLinkRows(await buildBase().where('parent_id', 'in', chunk).execute()));
      }
      return results;
    }

    let query = executor
      .selectFrom(DatasetTableName)
      .select(['_id', 'parent_id', 'type'])
      .where('team_id', '=', normalizedTeamId);
    if (activeOnly) {
      query = query.where('delete_time', 'is', null);
    }
    if (folderOnly) {
      query = query.where('type', '=', DatasetTypeEnum.folder);
    }
    if (parentId !== undefined) {
      if (parentId === null) {
        query = query.where('parent_id', 'is', null);
      } else {
        const normalizedParentId = this.tryNormalizeId(parentId);
        if (normalizedParentId === null) {
          return [];
        }
        query = query.where('parent_id', '=', normalizedParentId);
      }
    }
    return mapLinkRows(await query.execute());
  }

  async listFolderHierarchyNodes({
    teamId,
    ids,
    activeOnly = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    ids?: readonly string[];
    activeOnly?: boolean;
  } & DbReadOptions): Promise<DatasetFolderHierarchyNodeDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const buildBase = () => {
      let q = executor
        .selectFrom(DatasetTableName)
        .select(['_id', 'parent_id', 'type', 'ancestor_ids_json'])
        .where('team_id', '=', normalizedTeamId)
        .where('type', '=', DatasetTypeEnum.folder);
      if (activeOnly) {
        q = q.where('delete_time', 'is', null);
      }
      return q;
    };

    const mapNodes = (
      rows: Array<{
        _id: string;
        parent_id: string | null;
        type: string;
        ancestor_ids_json: unknown;
      }>
    ) =>
      this.parseList(
        rows.map((row) => ({
          _id: row._id,
          parentId: row.parent_id,
          type: row.type,
          ancestorIds: parseOptionalJson(row.ancestor_ids_json)
        })),
        DatasetFolderHierarchyNodeReadSchema
      );

    if (ids !== undefined) {
      const validIds = toUniqueEntityIds(ids);
      if (validIds.length === 0) {
        return [];
      }
      const results: DatasetFolderHierarchyNodeDTO[] = [];
      for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        results.push(...mapNodes(await buildBase().where('_id', 'in', chunk).execute()));
      }
      return results;
    }

    return mapNodes(await buildBase().execute());
  }

  async listActiveDescendantFolderIdsByAncestor({
    teamId,
    ancestorId,
    tx,
    useReadReplica
  }: { teamId: string; ancestorId: string } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAncestorId = this.tryNormalizeId(ancestorId);
    if (normalizedTeamId === null || normalizedAncestorId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(`${DatasetAncestorTableName} as a`)
      .innerJoin(`${DatasetTableName} as d`, (join) =>
        join.onRef('d._id', '=', 'a.dataset_id').onRef('d.team_id', '=', 'a.team_id')
      )
      .select(['d._id as _id'])
      .where('a.team_id', '=', normalizedTeamId)
      .where('a.ancestor_id', '=', normalizedAncestorId)
      .where('d.type', '=', DatasetTypeEnum.folder)
      .where('d.delete_time', 'is', null)
      .execute();
    return Array.from(new Set(this.parseList(rows, DatasetIdReadSchema).map((row) => row._id)));
  }

  async hasActiveChildInFolders({
    teamId,
    folderIds,
    datasetIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    folderIds: readonly string[];
    datasetIds: readonly string[];
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validFolderIds = toUniqueEntityIds(folderIds);
    const validDatasetIds = toUniqueEntityIds(datasetIds);
    if (normalizedTeamId === null || validFolderIds.length === 0 || validDatasetIds.length === 0) {
      return false;
    }

    for (const folderChunk of this.chunkBatch(
      validFolderIds,
      DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
    )) {
      for (const datasetChunk of this.chunkBatch(
        validDatasetIds,
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
      )) {
        const hit = await executor
          .selectFrom(DatasetTableName)
          .select(['_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('delete_time', 'is', null)
          .where('parent_id', 'in', folderChunk)
          .where('_id', 'in', datasetChunk)
          .limit(1)
          .executeTakeFirst();
        if (hit !== undefined) {
          return true;
        }
      }
    }
    return false;
  }

  async listDirectTreeChildren({
    teamId,
    parentIds,
    tx,
    useReadReplica
  }: { teamId: string; parentIds: readonly string[] } & DbReadOptions): Promise<
    DatasetTreeNodeDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validParentIds = toUniqueEntityIds(parentIds);
    if (normalizedTeamId === null || validParentIds.length === 0) {
      return [];
    }

    const results: DatasetTreeNodeDTO[] = [];
    for (const chunk of this.chunkBatch(validParentIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetTableName)
        .select(['_id', 'parent_id', 'inherit_permission'])
        .where('team_id', '=', normalizedTeamId)
        .where('parent_id', 'in', chunk)
        .execute();
      // 权限树级联展开禁止 Warn & Skip 静默丢行，避免遗漏子目录权限同步。
      for (const row of rows) {
        results.push(
          this.parseRow(
            {
              _id: row._id,
              parentId: row.parent_id,
              inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission)
            },
            DatasetTreeNodeReadSchema
          )
        );
      }
    }
    return results;
  }

  async listByParent({
    teamId,
    parentId,
    tx,
    useReadReplica
  }: { teamId: string; parentId: string } & DbReadOptions): Promise<DatasetDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedParentId = this.tryNormalizeId(parentId);
    if (normalizedTeamId === null || normalizedParentId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetTableName)
      .select(FULL_SELECT_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('parent_id', '=', normalizedParentId)
      .execute();
    return this.parseList(rows.map((row) => this.mapFullRow(row)));
  }

  async findSubtreeNodeById<TView extends DatasetSubtreeNodeView>({
    id,
    view,
    tx,
    useReadReplica
  }: { id: string; view: TView } & DbReadOptions): Promise<
    DatasetSubtreeNodeViewMap[TView] | null
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    switch (view) {
      case 'id': {
        const row = await executor
          .selectFrom(DatasetTableName)
          .select(['_id'])
          .where('_id', '=', normalizedId)
          .limit(1)
          .executeTakeFirst();
        return this.parseNullable(row, DatasetIdReadSchema) as
          | DatasetSubtreeNodeViewMap[TView]
          | null;
      }
      case 'deleteState': {
        const row = await executor
          .selectFrom(DatasetTableName)
          .select(['_id', 'delete_time'])
          .where('_id', '=', normalizedId)
          .limit(1)
          .executeTakeFirst();
        return (
          row
            ? this.parseNullable(
                { _id: row._id, deleteTime: row.delete_time },
                DatasetDeleteStateReadSchema
              )
            : null
        ) as DatasetSubtreeNodeViewMap[TView] | null;
      }
      case 'deleteCleanup': {
        const row = await executor
          .selectFrom(DatasetTableName)
          .select(['_id', 'team_id', 'avatar'])
          .where('_id', '=', normalizedId)
          .limit(1)
          .executeTakeFirst();
        return (
          row
            ? this.parseNullable(
                { _id: row._id, teamId: row.team_id, avatar: row.avatar },
                DatasetDeleteNodeReadSchema
              )
            : null
        ) as DatasetSubtreeNodeViewMap[TView] | null;
      }
    }
  }

  async listSubtreeNodesByParent<TView extends DatasetSubtreeNodeView>({
    teamId,
    parentId,
    view,
    tx,
    useReadReplica
  }: { teamId: string; parentId: string; view: TView } & DbReadOptions): Promise<
    DatasetSubtreeNodeViewMap[TView][]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedParentId = this.tryNormalizeId(parentId);
    if (normalizedTeamId === null || normalizedParentId === null) {
      return [];
    }

    // 子树遍历禁止 Warn & Skip 静默丢行（会漏掉整棵后代分支导致删除/清理留下孤儿）。
    switch (view) {
      case 'id': {
        const rows = await executor
          .selectFrom(DatasetTableName)
          .select(['_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('parent_id', '=', normalizedParentId)
          .execute();
        return rows.map((row) =>
          this.parseRow(row, DatasetIdReadSchema)
        ) as DatasetSubtreeNodeViewMap[TView][];
      }
      case 'deleteState': {
        const rows = await executor
          .selectFrom(DatasetTableName)
          .select(['_id', 'delete_time'])
          .where('team_id', '=', normalizedTeamId)
          .where('parent_id', '=', normalizedParentId)
          .execute();
        return rows.map((row) =>
          this.parseRow({ _id: row._id, deleteTime: row.delete_time }, DatasetDeleteStateReadSchema)
        ) as DatasetSubtreeNodeViewMap[TView][];
      }
      case 'deleteCleanup': {
        const rows = await executor
          .selectFrom(DatasetTableName)
          .select(['_id', 'team_id', 'avatar'])
          .where('team_id', '=', normalizedTeamId)
          .where('parent_id', '=', normalizedParentId)
          .execute();
        return rows.map((row) =>
          this.parseRow(
            { _id: row._id, teamId: row.team_id, avatar: row.avatar },
            DatasetDeleteNodeReadSchema
          )
        ) as DatasetSubtreeNodeViewMap[TView][];
      }
    }
  }

  async listActiveForList({
    teamId,
    access,
    parentScope,
    types,
    creatorTmbIds,
    searchKey,
    sort,
    tx,
    useReadReplica
  }: {
    teamId: string;
    access: DatasetAccessScope;
    parentScope: DatasetListParentScope;
    types?: readonly DatasetTypeEnum[];
    creatorTmbIds?: readonly string[];
    searchKey?: string;
    sort?: DatasetListSort;
  } & DbReadOptions): Promise<DatasetListItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const filter = this.resolveActiveListFilter({
      teamId,
      access,
      parentScope,
      types,
      creatorTmbIds,
      searchKey
    });
    if (filter === null) {
      return [];
    }

    if (this.needsBudgetedActiveListResolution(filter)) {
      const plan = this.planBudgetedActiveListPartitions(filter);
      const matchedRows: Array<Pick<DatasetSelectableRow, (typeof LIST_ITEM_COLUMNS)[number]>> = [];
      await this.forEachActiveListPartitionCursorBatch(
        filter,
        plan,
        () => executor.selectFrom(DatasetTableName).select(LIST_ITEM_COLUMNS),
        (batch) => {
          for (const row of batch) {
            if (this.matchesActiveListPlanSnapshot(filter, plan, row)) {
              matchedRows.push(row);
            }
          }
        }
      );
      this.sortListItems(matchedRows, sort);
      return this.parseList(
        matchedRows.map((row) => this.mapListItemRow(row)),
        DatasetListItemReadSchema
      );
    }

    const query = this.applyListSort(
      this.applyActiveListFilter(
        executor.selectFrom(DatasetTableName).select(LIST_ITEM_COLUMNS),
        filter
      ),
      sort
    );
    const rows = await query.execute();
    return this.parseList(
      rows.map((row) => this.mapListItemRow(row)),
      DatasetListItemReadSchema
    );
  }

  async listActiveVisibleLinks({
    teamId,
    access,
    parentScope,
    types,
    creatorTmbIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    access: DatasetAccessScope;
    parentScope: DatasetListParentScope;
    types?: readonly DatasetTypeEnum[];
    creatorTmbIds?: readonly string[];
  } & DbReadOptions): Promise<DatasetParentLinkDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const filter = this.resolveActiveListFilter({
      teamId,
      access,
      parentScope,
      types,
      creatorTmbIds
    });
    if (filter === null) {
      return [];
    }

    if (this.needsBudgetedActiveListResolution(filter)) {
      const plan = this.planBudgetedActiveListPartitions(filter);
      // 仅投影链路窄列；绝不拉取 intro/avatar/chunk_settings_json 等宽列，仅在需内存复验时补最小列。
      const selectCols: Array<keyof DatasetSelectableRow> = ['_id', 'parent_id', 'type'];
      if (plan.needsAccessPostFilter || plan.needsCreatorPostFilter) {
        selectCols.push('tmb_id');
      }
      if (plan.needsAccessPostFilter) {
        selectCols.push('api_dataset_server_json');
      }
      const results: DatasetParentLinkDTO[] = [];
      await this.forEachActiveListPartitionCursorBatch(
        filter,
        plan,
        () => executor.selectFrom(DatasetTableName).select(selectCols),
        (batch) => {
          const matched =
            plan.needsAccessPostFilter || plan.needsCreatorPostFilter || plan.needsParentPostFilter
              ? batch.filter((row) => this.matchesActiveListPlanSnapshot(filter, plan, row))
              : batch;
          if (matched.length > 0) {
            results.push(
              ...this.parseList(
                matched.map((row) => ({ _id: row._id, parentId: row.parent_id, type: row.type })),
                DatasetParentLinkReadSchema
              )
            );
          }
        }
      );
      return results;
    }

    const rows = await this.applyActiveListFilter(
      executor.selectFrom(DatasetTableName).select(['_id', 'parent_id', 'type']),
      filter
    ).execute();
    return this.parseList(
      rows.map((row) => ({ _id: row._id, parentId: row.parent_id, type: row.type })),
      DatasetParentLinkReadSchema
    );
  }

  async listActiveListItemsByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<DatasetListItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetListItemDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetTableName)
        .select(LIST_ITEM_COLUMNS)
        .where('_id', 'in', chunk)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => this.mapListItemRow(row)),
          DatasetListItemReadSchema
        )
      );
    }
    return results;
  }

  async findActivePageForList({
    teamId,
    access,
    parentScope,
    types,
    creatorTmbIds,
    searchKey,
    sort,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    access: DatasetAccessScope;
    parentScope: DatasetListParentScope;
    types?: readonly DatasetTypeEnum[];
    creatorTmbIds?: readonly string[];
    searchKey?: string;
    sort?: DatasetListSort;
    offset: number;
    limit: number;
  } & DbReadOptions): Promise<{ total: number; list: DatasetListItemDTO[] }> {
    const executor = this.readDb({ tx, useReadReplica });
    const filter = this.resolveActiveListFilter({
      teamId,
      access,
      parentScope,
      types,
      creatorTmbIds,
      searchKey
    });
    if (filter === null) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = Number.isFinite(limit) ? Math.trunc(limit) : 0;
    // 拦截 `offset + limit` 超出安全整数范围（SQL INT64 OFFSET/LIMIT 与 top-K 窗口），仅计数并返回空页。
    const offsetOutOfRange = safeLimit > 0 && isQueryOffsetOutOfRange(safeOffset, safeLimit);

    if (this.needsBudgetedActiveListResolution(filter)) {
      const plan = this.planBudgetedActiveListPartitions(filter);
      const sortNeedsUpdateTime = sort !== 'createTimeAsc' && sort !== 'createTimeDesc';
      const targetWindow = safeOffset + Math.max(0, safeLimit);
      const compareEntry = (a: DatasetSortKeyRow, b: DatasetSortKeyRow) =>
        compareDatasetListSortEntry(a, b, sort);
      const recheckParent = filter.parentMode.kind !== 'any';

      if (
        plan.canExactCountInSql &&
        !offsetOutOfRange &&
        (safeLimit <= 0 || targetWindow <= DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)
      ) {
        let total = 0;
        for (const partition of plan.partitions) {
          const countRow = await this.applyActiveListPartition(
            executor.selectFrom(DatasetTableName).select(sql<string>`COUNT(*)`.as('cnt')),
            filter,
            plan,
            partition
          ).executeTakeFirst();
          total += Number(countRow?.cnt ?? 0);
        }
        if (safeLimit <= 0 || total === 0) {
          return { total, list: [] };
        }

        // 窗口 <= 500：每互斥分片直接 ORDER BY ... LIMIT targetWindow 并有界堆归并裁剪。
        type FastDatasetRow = Pick<DatasetSelectableRow, (typeof LIST_ITEM_COLUMNS)[number]>;
        const heap: Array<DatasetSortKeyRow & { row: FastDatasetRow }> = [];
        for (const partition of plan.partitions) {
          const rows = await this.applyListSort(
            this.applyActiveListPartition(
              executor.selectFrom(DatasetTableName).select(LIST_ITEM_COLUMNS),
              filter,
              plan,
              partition
            ),
            sort
          )
            .limit(targetWindow)
            .execute();
          for (const row of rows) {
            if (
              recheckParent &&
              !this.matchesActiveListPlanSnapshot(filter, plan, row, { recheckParent: true })
            ) {
              continue;
            }
            pushBoundedTopK({
              heap,
              item: {
                _id: row._id,
                _uMs: row.update_time?.getTime() ?? Number.NEGATIVE_INFINITY,
                row
              },
              limit: targetWindow,
              compare: compareEntry
            });
          }
        }
        heap.sort(compareEntry);
        return {
          total,
          list: this.parseList(
            heap.slice(safeOffset, targetWindow).map((entry) => this.mapListItemRow(entry.row)),
            DatasetListItemReadSchema
          )
        };
      }

      // 多维超预算需内存复验或深分页窗口 > 500：游标窄列扫边计数边维护有界 top-K，再按最终页 ID 回查整行。
      const scanCols: Array<keyof DatasetSelectableRow> = ['_id'];
      if (sortNeedsUpdateTime) {
        scanCols.push('update_time');
      }
      if (plan.needsAccessPostFilter || plan.needsCreatorPostFilter) {
        scanCols.push('tmb_id');
      }
      if (plan.needsAccessPostFilter) {
        scanCols.push('api_dataset_server_json');
      }
      if (plan.needsParentPostFilter || recheckParent) {
        scanCols.push('parent_id');
      }
      let total = 0;
      const keyHeap: DatasetSortKeyRow[] = [];
      await this.forEachActiveListPartitionCursorBatch(
        filter,
        plan,
        () => executor.selectFrom(DatasetTableName).select(scanCols),
        (batch) => {
          for (const row of batch) {
            if (
              (!plan.canExactCountInSql || recheckParent) &&
              !this.matchesActiveListPlanSnapshot(filter, plan, row, { recheckParent })
            ) {
              continue;
            }
            total += 1;
            if (safeLimit > 0 && !offsetOutOfRange) {
              pushBoundedTopK({
                heap: keyHeap,
                item: {
                  _id: row._id,
                  _uMs:
                    sortNeedsUpdateTime && row.update_time instanceof Date
                      ? row.update_time.getTime()
                      : Number.NEGATIVE_INFINITY
                },
                limit: targetWindow,
                compare: compareEntry
              });
            }
          }
        }
      );
      if (safeLimit <= 0 || total === 0 || offsetOutOfRange) {
        return { total, list: [] };
      }
      keyHeap.sort(compareEntry);
      const pageIds = keyHeap.slice(safeOffset, targetWindow).map((entry) => entry._id);
      if (pageIds.length === 0) {
        return { total, list: [] };
      }

      const fetchedRows: Array<Pick<DatasetSelectableRow, (typeof LIST_ITEM_COLUMNS)[number]>> = [];
      for (const chunk of this.chunkBatch(pageIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const rows = await this.applyActiveListScalarPredicates(
          executor.selectFrom(DatasetTableName).select(LIST_ITEM_COLUMNS),
          filter,
          {
            includeAccessInSql: plan.pushAccessInSql,
            includeCreatorsInSql: plan.pushCreatorsInSql,
            includeParentScopeInSql: plan.pushParentScopeInSql
          }
        )
          .where('_id', 'in', chunk)
          .execute();
        for (const row of rows) {
          // 最终按 ID 回表不携带分片轴谓词，需复验所有未下推到最终 SQL 的可变作用域条件。
          if (
            this.matchesActiveListPlanSnapshot(filter, plan, row, {
              recheckParent,
              finalFetch: true
            })
          ) {
            fetchedRows.push(row);
          }
        }
      }
      this.sortListItems(fetchedRows, sort);
      return {
        total,
        list: this.parseList(
          fetchedRows.map((row) => this.mapListItemRow(row)),
          DatasetListItemReadSchema
        )
      };
    }

    const countRow = await this.applyActiveListFilter(
      executor.selectFrom(DatasetTableName).select(sql<string>`COUNT(*)`.as('cnt')),
      filter
    ).executeTakeFirst();
    const total = Number(countRow?.cnt ?? 0);
    if (safeLimit <= 0 || total === 0 || offsetOutOfRange) {
      return { total, list: [] };
    }

    const rows = await this.applyListSort(
      this.applyActiveListFilter(
        executor.selectFrom(DatasetTableName).select(LIST_ITEM_COLUMNS),
        filter
      ),
      sort
    )
      .offset(safeOffset)
      .limit(safeLimit)
      .execute();

    return {
      total,
      list: this.parseList(
        rows.map((row) => this.mapListItemRow(row)),
        DatasetListItemReadSchema
      )
    };
  }

  async findAdminPage({
    teamId,
    datasetId,
    datasetName,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId?: string;
    datasetId?: string;
    datasetName?: string;
    offset: number;
    limit: number;
  } & DbReadOptions): Promise<{ total: number; list: DatasetAdminListItemDTO[] }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedDatasetId =
      datasetId !== undefined ? this.tryNormalizeId(datasetId) : undefined;
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedDatasetId === null || normalizedTeamId === null) {
      return { total: 0, list: [] };
    }

    const applyFilters = <TOutput>(
      base: SelectQueryBuilder<DatasetDatabase, 'datasets', TOutput>
    ) => {
      let q = base;
      if (normalizedDatasetId !== undefined) {
        q = q.where('_id', '=', normalizedDatasetId);
      }
      if (normalizedTeamId !== undefined) {
        q = q.where('team_id', '=', normalizedTeamId);
      }
      if (datasetName) {
        const pattern = `%${escapeOceanBaseLikePattern(datasetName.toLowerCase())}%`;
        q = q.where(sqlLikeWithEscape(sql`LOWER(${sql.ref('name')})`, pattern));
      }
      return q;
    };

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = Number.isFinite(limit) ? Math.trunc(limit) : 0;
    const offsetOutOfRange = safeLimit > 0 && isQueryOffsetOutOfRange(safeOffset, safeLimit);

    const countRow = await applyFilters(
      executor.selectFrom(DatasetTableName).select(sql<string>`COUNT(*)`.as('cnt'))
    ).executeTakeFirst();
    const total = Number(countRow?.cnt ?? 0);
    if (safeLimit <= 0 || total === 0 || offsetOutOfRange) {
      return { total, list: [] };
    }

    const rows = await applyFilters(
      executor.selectFrom(DatasetTableName).select(['_id', 'name', 'intro', 'team_id', 'tmb_id'])
    )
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
          intro: row.intro,
          teamId: row.team_id,
          tmbId: row.tmb_id
        })),
        DatasetAdminListItemReadSchema
      )
    };
  }

  async count({
    teamId,
    teamIds,
    type,
    excludeFolder = false,
    activeOnly = false,
    tx,
    useReadReplica
  }: {
    teamId?: string;
    teamIds?: readonly string[];
    type?: DatasetTypeEnum;
    excludeFolder?: boolean;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    if (excludeFolder && type === DatasetTypeEnum.folder) {
      return 0;
    }

    const scopedTeamIds = resolveEntityIdScope({ singleId: teamId, multiIds: teamIds });
    if (scopedTeamIds === null) {
      return 0;
    }

    const buildBase = () => {
      let q = executor.selectFrom(DatasetTableName).select(sql<string>`COUNT(*)`.as('cnt'));
      if (type !== undefined) {
        q = q.where('type', '=', type);
      } else if (excludeFolder) {
        q = q.where('type', '!=', DatasetTypeEnum.folder);
      }
      if (activeOnly) {
        q = q.where('delete_time', 'is', null);
      }
      return q;
    };

    if (scopedTeamIds !== undefined) {
      let total = 0;
      for (const chunk of this.chunkBatch(scopedTeamIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const row = await (
          chunk.length === 1
            ? buildBase().where('team_id', '=', chunk[0]!)
            : buildBase().where('team_id', 'in', chunk)
        ).executeTakeFirst();
        total += Number(row?.cnt ?? 0);
      }
      return total;
    }

    const row = await buildBase().executeTakeFirst();
    return Number(row?.cnt ?? 0);
  }

  async countActiveByExternalPluginId({
    pluginId,
    tx,
    useReadReplica
  }: { pluginId: string } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    if (!pluginId) {
      return 0;
    }
    const pluginIdHash = createHash('sha256').update(pluginId, 'utf8').digest('hex');
    const row = await executor
      .selectFrom(DatasetTableName)
      .select(sql<string>`COUNT(*)`.as('cnt'))
      .where('type', '=', DatasetTypeEnum.externalDataset)
      .where('external_plugin_id_hash', '=', pluginIdHash)
      .where('delete_time', 'is', null)
      .where(
        sql<SqlBool>`JSON_TYPE(JSON_EXTRACT(${sql.ref('external_dataset_config_json')}, '$.pluginId')) = 'STRING' AND CAST(JSON_UNQUOTE(JSON_EXTRACT(${sql.ref('external_dataset_config_json')}, '$.pluginId')) AS BINARY) = ${sqlOceanBaseBinary(pluginId)}`
      )
      .executeTakeFirst();
    return Number(row?.cnt ?? 0);
  }

  async findPermissionSyncContext({
    datasetId,
    teamId,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    teamId: string;
  } & DbReadOptions): Promise<DatasetPermissionSyncContextDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedDatasetId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetTableName)
      .select(['tmb_id', 'collection_permission_enabled', 'api_dataset_server_json'])
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .limit(1)
      .executeTakeFirst();
    return row
      ? this.parseNullable(
          {
            tmbId: row.tmb_id,
            collectionPermissionEnabled: parseOceanBaseTinyIntBoolean(
              row.collection_permission_enabled
            ),
            apiDatasetServer: parseOptionalJson(row.api_dataset_server_json)
          },
          DatasetPermissionSyncContextReadSchema
        )
      : null;
  }

  bumpCollectionPermissionVersion({
    datasetId,
    teamId,
    tx
  }: {
    datasetId: string;
    teamId: string;
  } & DbWriteOptions): Promise<DatasetPermissionLockDTO | null> {
    return this.bumpVersionAndSelect({
      datasetId,
      teamId,
      versionColumn: 'collection_permission_version',
      tx,
      selectAfter: async (executor, normalizedDatasetId, normalizedTeamId) => {
        const row = await executor
          .selectFrom(DatasetTableName)
          .select(['api_dataset_server_json', 'collection_permission_task_enable'])
          .where('_id', '=', normalizedDatasetId)
          .where('team_id', '=', normalizedTeamId)
          .limit(1)
          .executeTakeFirst();
        return row
          ? this.parseNullable(
              {
                apiDatasetServer: parseOptionalJson(row.api_dataset_server_json),
                collectionPermissionTask: mapCollectionPermissionTaskDirection(
                  row.collection_permission_task_enable
                )
              },
              DatasetPermissionLockReadSchema
            )
          : null;
      }
    });
  }

  lockCollectionPermissionFlag({
    datasetId,
    teamId,
    tx
  }: {
    datasetId: string;
    teamId: string;
  } & DbWriteOptions): Promise<
    (DatasetCollectionPermissionFlagDTO & { rebuilding?: boolean }) | null
  > {
    return this.bumpVersionAndSelect({
      datasetId,
      teamId,
      versionColumn: 'collection_permission_version',
      tx,
      selectAfter: async (executor, normalizedDatasetId, normalizedTeamId) => {
        const row = await executor
          .selectFrom(DatasetTableName)
          .select([
            '_id',
            'collection_permission_enabled',
            'collection_permission_task_enable',
            'rebuild_task_run_id'
          ])
          .where('_id', '=', normalizedDatasetId)
          .where('team_id', '=', normalizedTeamId)
          .limit(1)
          .executeTakeFirst();
        if (!row) return null;
        const parsed = this.parseNullable(
          {
            _id: row._id,
            collectionPermissionEnabled: parseOceanBaseTinyIntBoolean(
              row.collection_permission_enabled
            ),
            collectionPermissionTask: mapCollectionPermissionTaskDirection(
              row.collection_permission_task_enable
            )
          },
          DatasetCollectionPermissionFlagReadSchema
        );
        return parsed
          ? {
              ...parsed,
              ...(row.rebuild_task_run_id !== null && row.rebuild_task_run_id !== undefined
                ? { rebuilding: true }
                : {})
            }
          : null;
      }
    });
  }

  async findCollectionPermissionFlag({
    datasetId,
    teamId,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    teamId: string;
  } & DbReadOptions): Promise<DatasetCollectionPermissionFlagDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedDatasetId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetTableName)
      .select(['_id', 'collection_permission_enabled', 'collection_permission_task_enable'])
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .limit(1)
      .executeTakeFirst();
    return row
      ? this.parseNullable(
          {
            _id: row._id,
            collectionPermissionEnabled: parseOceanBaseTinyIntBoolean(
              row.collection_permission_enabled
            ),
            collectionPermissionTask: mapCollectionPermissionTaskDirection(
              row.collection_permission_task_enable
            )
          },
          DatasetCollectionPermissionFlagReadSchema
        )
      : null;
  }

  async listCollectionPermissionFlagsByIds({
    datasetIds,
    teamId,
    tx,
    useReadReplica
  }: { datasetIds: readonly string[]; teamId?: string } & DbReadOptions): Promise<
    DatasetCollectionPermissionFlagDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const validIds = toUniqueEntityIds(datasetIds);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionPermissionFlagDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(DatasetTableName)
        .select(['_id', 'collection_permission_enabled', 'collection_permission_task_enable'])
        .where('_id', 'in', chunk);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const rows = await query.execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row._id,
            collectionPermissionEnabled: parseOceanBaseTinyIntBoolean(
              row.collection_permission_enabled
            ),
            collectionPermissionTask: mapCollectionPermissionTaskDirection(
              row.collection_permission_task_enable
            )
          })),
          DatasetCollectionPermissionFlagReadSchema
        )
      );
    }
    return results;
  }

  async findApiServerById({
    datasetId,
    teamId,
    activeOnly = false,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    teamId?: string;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<DatasetApiServerDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedDatasetId === null || normalizedTeamId === null) {
      return null;
    }

    let query = executor
      .selectFrom(DatasetTableName)
      .select(['_id', 'api_dataset_server_json', 'collection_permission_task_enable'])
      .where('_id', '=', normalizedDatasetId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }
    if (activeOnly) {
      query = query.where('delete_time', 'is', null);
    }
    const row = await query.limit(1).executeTakeFirst();
    return row
      ? this.parseNullable(
          {
            _id: row._id,
            apiDatasetServer: parseOptionalJson(row.api_dataset_server_json),
            collectionPermissionTask: mapCollectionPermissionTaskDirection(
              row.collection_permission_task_enable
            )
          },
          DatasetApiServerReadSchema
        )
      : null;
  }

  async findPermissionSyncTarget({
    datasetId,
    activeOnly = false,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<DatasetPermissionSyncTargetDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedDatasetId === null) {
      return null;
    }

    let query = executor
      .selectFrom(DatasetTableName)
      .select(['_id', 'team_id', 'api_dataset_server_json'])
      .where('_id', '=', normalizedDatasetId);
    if (activeOnly) {
      query = query.where('delete_time', 'is', null);
    }
    const row = await query.limit(1).executeTakeFirst();
    return row
      ? this.parseNullable(
          {
            _id: row._id,
            teamId: row.team_id,
            apiDatasetServer: parseOptionalJson(row.api_dataset_server_json)
          },
          DatasetPermissionSyncTargetReadSchema
        )
      : null;
  }

  async findCollectionPermissionMeta({
    datasetId,
    teamId,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    teamId: string;
  } & DbReadOptions): Promise<DatasetCollectionPermissionMetaDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedDatasetId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetTableName)
      .select([
        '_id',
        'collection_permission_enabled',
        'collection_permission_task_enable',
        'api_dataset_server_json'
      ])
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .limit(1)
      .executeTakeFirst();
    return row
      ? this.parseNullable(
          {
            _id: row._id,
            collectionPermissionEnabled: parseOceanBaseTinyIntBoolean(
              row.collection_permission_enabled
            ),
            collectionPermissionTask: mapCollectionPermissionTaskDirection(
              row.collection_permission_task_enable
            ),
            apiDatasetServer: parseOptionalJson(row.api_dataset_server_json)
          },
          DatasetCollectionPermissionMetaReadSchema
        )
      : null;
  }

  lockCollectionPermissionMeta({
    datasetId,
    teamId,
    tx
  }: {
    datasetId: string;
    teamId: string;
  } & DbWriteOptions): Promise<DatasetCollectionPermissionMetaDTO | null> {
    return this.bumpVersionAndSelect({
      datasetId,
      teamId,
      versionColumn: 'collection_permission_version',
      tx,
      selectAfter: async (executor, normalizedDatasetId, normalizedTeamId) => {
        const row = await executor
          .selectFrom(DatasetTableName)
          .select([
            '_id',
            'collection_permission_enabled',
            'collection_permission_task_enable',
            'api_dataset_server_json'
          ])
          .where('_id', '=', normalizedDatasetId)
          .where('team_id', '=', normalizedTeamId)
          .limit(1)
          .executeTakeFirst();
        return row
          ? this.parseNullable(
              {
                _id: row._id,
                collectionPermissionEnabled: parseOceanBaseTinyIntBoolean(
                  row.collection_permission_enabled
                ),
                collectionPermissionTask: mapCollectionPermissionTaskDirection(
                  row.collection_permission_task_enable
                ),
                apiDatasetServer: parseOptionalJson(row.api_dataset_server_json)
              },
              DatasetCollectionPermissionMetaReadSchema
            )
          : null;
      }
    });
  }

  async findTypeAndApiServer({
    datasetId,
    teamId,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    teamId: string;
  } & DbReadOptions): Promise<DatasetTypeApiServerDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedDatasetId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetTableName)
      .select(['_id', 'type', 'api_dataset_server_json'])
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .limit(1)
      .executeTakeFirst();
    return row
      ? this.parseNullable(
          {
            _id: row._id,
            type: row.type,
            apiDatasetServer: parseOptionalJson(row.api_dataset_server_json)
          },
          DatasetTypeApiServerReadSchema
        )
      : null;
  }

  lockPermissionUpdateState({
    datasetId,
    teamId,
    tx
  }: {
    datasetId: string;
    teamId: string;
  } & DbWriteOptions): Promise<DatasetPermissionUpdateLockDTO | null> {
    return this.bumpVersionAndSelect({
      datasetId,
      teamId,
      versionColumn: 'collection_permission_version',
      activeOnly: true,
      tx,
      selectAfter: async (executor, normalizedDatasetId, normalizedTeamId) => {
        const row = await executor
          .selectFrom(DatasetTableName)
          .select(PERMISSION_UPDATE_LOCK_COLUMNS)
          .where('_id', '=', normalizedDatasetId)
          .where('team_id', '=', normalizedTeamId)
          .where('delete_time', 'is', null)
          .limit(1)
          .executeTakeFirst();
        return row
          ? this.parseNullable(
              {
                _id: row._id,
                type: row.type,
                agentModelId: row.agent_model_id,
                vlmModelId: row.vlm_model_id,
                vectorModelId: row.vector_model_id,
                chunkSettings: parseOptionalJson(row.chunk_settings_json),
                collectionPermissionEnabled: parseOceanBaseTinyIntBoolean(
                  row.collection_permission_enabled
                ),
                collectionPermissionTask: mapCollectionPermissionTaskDirection(
                  row.collection_permission_task_enable
                ),
                apiDatasetServer: parseOptionalJson(row.api_dataset_server_json),
                externalDatasetConfig: parseOptionalJson(row.external_dataset_config_json)
              },
              DatasetPermissionUpdateLockReadSchema
            )
          : null;
      }
    });
  }

  async listCollectionPermissionStatesByParents({
    teamId,
    parentIds,
    tx,
    useReadReplica
  }: { teamId: string; parentIds: readonly string[] } & DbReadOptions): Promise<
    DatasetCollectionPermissionStateDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validParentIds = toUniqueEntityIds(parentIds);
    if (normalizedTeamId === null || validParentIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionPermissionStateDTO[] = [];
    for (const chunk of this.chunkBatch(validParentIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetTableName)
        .select(COLLECTION_PERMISSION_STATE_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('parent_id', 'in', chunk)
        .execute();
      // 跨树集合 ACL 传播按层展开禁止 Warn & Skip，避免静默跳过子节点及其整棵子树。
      for (const row of rows) {
        results.push(
          this.parseRow(
            {
              _id: row._id,
              parentId: row.parent_id,
              type: row.type,
              inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission),
              apiDatasetServer: parseOptionalJson(row.api_dataset_server_json)
            },
            DatasetCollectionPermissionStateReadSchema
          )
        );
      }
    }
    return results;
  }

  async *iteratePermissionTasks(staleAfterMs: number): AsyncGenerator<CollectionPermissionTaskRow> {
    const executor = this.readDb({ useReadReplica: false });
    const before = new Date((await this.getServerTime()).getTime() - staleAfterMs);
    let cursorUpdatedAt: Date | undefined;
    let cursorId: string | undefined;

    while (true) {
      let query = executor
        .selectFrom(DatasetTableName)
        .select([
          '_id',
          'team_id',
          'collection_permission_task_json',
          'collection_permission_task_updated_at'
        ])
        .where('is_deleted', '=', 0)
        .where('delete_time', 'is', null)
        .where('collection_permission_task_updated_at', 'is not', null)
        .where('collection_permission_task_updated_at', '<=', before)
        .orderBy('collection_permission_task_updated_at', 'asc')
        .orderBy('_id', 'asc')
        .limit(PERMISSION_TASK_BATCH_SIZE);
      if (cursorUpdatedAt !== undefined && cursorId !== undefined) {
        const lastTime = cursorUpdatedAt;
        const lastId = cursorId;
        query = query.where((eb) =>
          eb.or([
            eb('collection_permission_task_updated_at', '>', lastTime),
            eb.and([
              eb('collection_permission_task_updated_at', '=', lastTime),
              eb('_id', '>', lastId)
            ])
          ])
        );
      }

      const rows = await query.execute();
      if (rows.length === 0) break;
      const tail = rows[rows.length - 1]!;
      cursorUpdatedAt = tail.collection_permission_task_updated_at ?? undefined;
      cursorId = tail._id;

      for (const parsed of this.parseList(
        rows.map((row) => ({
          _id: row._id,
          teamId: row.team_id,
          collectionPermissionTask: parseOptionalJson(row.collection_permission_task_json)
        })),
        CollectionPermissionTaskRowSchema
      )) {
        yield parsed;
      }

      if (rows.length < PERMISSION_TASK_BATCH_SIZE || cursorUpdatedAt === undefined) {
        break;
      }
    }
  }

  async advancePermissionTask({
    teamId,
    datasetId,
    expected,
    next,
    tx
  }: Parameters<DatasetRepository['advancePermissionTask']>[0]): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedDatasetId === null || normalizedTeamId === null || (!expected && !next)) {
      return false;
    }

    const task = next ? CollectionPermissionTaskSchema.parse(next) : undefined;
    let query = executor
      .updateTable(DatasetTableName)
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null);

    if (expected) {
      query = query
        .where('collection_permission_task_enable', '=', expected.enable ? 1 : 0)
        .where(
          'collection_permission_task_run_id',
          '=',
          sqlOceanBaseBinary(expected.progress.runId)
        )
        .where('collection_permission_task_step', '=', expected.progress.step);
    } else {
      query = query.where('collection_permission_task_json', 'is', null);
    }

    const res = await query
      .set(
        task
          ? {
              collection_permission_enabled: 0,
              collection_permission_task_enable: task.enable ? 1 : 0,
              collection_permission_task_run_id: sqlOceanBaseBinary(task.progress.runId),
              collection_permission_task_step: task.progress.step,
              collection_permission_task_json: sqlOceanBaseJson(
                omitUndefinedFields({
                  enable: task.enable,
                  progress: omitUndefinedFields(task.progress)
                })
              ),
              collection_permission_task_updated_at: sql<Date>`UTC_TIMESTAMP(3)`
            }
          : {
              collection_permission_enabled: expected!.enable ? 1 : 0,
              collection_permission_task_enable: null,
              collection_permission_task_run_id: null,
              collection_permission_task_step: null,
              collection_permission_task_json: null,
              collection_permission_task_updated_at: null
            }
      )
      .limit(1)
      .executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) > 0n;
  }

  async *iterateRebuildTasks(staleAfterMs: number) {
    const executor = this.readDb({ useReadReplica: false });
    const before = new Date((await this.getServerTime()).getTime() - staleAfterMs);
    let cursorUpdatedAt: Date | undefined;
    let cursorId: string | undefined;

    while (true) {
      let query = executor
        .selectFrom(DatasetTableName)
        .select(['_id', 'team_id', 'rebuild_task_json', 'rebuild_task_updated_at'])
        .where('is_deleted', '=', 0)
        .where('delete_time', 'is', null)
        .where('rebuild_task_updated_at', 'is not', null)
        .where('rebuild_task_updated_at', '<=', before)
        .orderBy('rebuild_task_updated_at', 'asc')
        .orderBy('_id', 'asc')
        .limit(REBUILD_TASK_BATCH_SIZE);
      if (cursorUpdatedAt !== undefined && cursorId !== undefined) {
        const lastTime = cursorUpdatedAt;
        const lastId = cursorId;
        query = query.where((eb) =>
          eb.or([
            eb('rebuild_task_updated_at', '>', lastTime),
            eb.and([eb('rebuild_task_updated_at', '=', lastTime), eb('_id', '>', lastId)])
          ])
        );
      }

      const rows = await query.execute();
      if (rows.length === 0) break;
      const tail = rows[rows.length - 1]!;
      cursorUpdatedAt = tail.rebuild_task_updated_at ?? undefined;
      cursorId = tail._id;

      for (const parsed of this.parseList(
        rows.map((row) => ({
          _id: row._id,
          teamId: row.team_id,
          rebuildTask: {
            ...parseRebuildTaskObject(row.rebuild_task_json),
            updatedAt: row.rebuild_task_updated_at
          }
        })),
        DatasetRebuildRowSchema
      )) {
        yield parsed;
      }

      if (rows.length < REBUILD_TASK_BATCH_SIZE || cursorUpdatedAt === undefined) {
        break;
      }
    }
  }

  async findRebuildTask({
    teamId,
    datasetId,
    tx
  }: Parameters<DatasetRepository['findRebuildTask']>[0]) {
    const executor = this.readDb({ tx });
    const normalizedTeamId = this.normalizeId(EntityIdStringSchema.parse(teamId));
    const normalizedDatasetId = this.normalizeId(EntityIdStringSchema.parse(datasetId));
    const row = await executor
      .selectFrom(DatasetTableName)
      .select([
        '_id',
        'team_id',
        'rebuild_task_json',
        'rebuild_task_run_id',
        'rebuild_task_updated_at'
      ])
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    if (!row) return undefined;
    if (
      row.rebuild_task_json === null &&
      row.rebuild_task_run_id === null &&
      row.rebuild_task_updated_at === null
    ) {
      return undefined;
    }
    const parsed = this.parseRow(
      {
        _id: row._id,
        teamId: row.team_id,
        rebuildTask: {
          ...parseRebuildTaskObject(row.rebuild_task_json),
          updatedAt: row.rebuild_task_updated_at
        }
      },
      DatasetRebuildRowSchema
    );
    return parsed.rebuildTask;
  }

  async advanceRebuildTask({
    teamId,
    datasetId,
    expected,
    next,
    tx
  }: Parameters<DatasetRepository['advanceRebuildTask']>[0]): Promise<boolean> {
    const executor = this.db(tx);
    if (!expected && !next) return false;
    const normalizedTeamId = this.normalizeId(EntityIdStringSchema.parse(teamId));
    const normalizedDatasetId = this.normalizeId(EntityIdStringSchema.parse(datasetId));
    const task = next ? DatasetRebuildTaskSchema.parse(next) : undefined;

    let query = executor
      .updateTable(DatasetTableName)
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null);
    if (expected) {
      query = query
        .where('rebuild_task_run_id', '=', sqlOceanBaseBinary(expected.runId))
        .where('rebuild_task_step', '=', expected.step);
    } else {
      query = query.where('rebuild_task_run_id', 'is', null);
    }

    const res = await query
      .set(
        task
          ? {
              rebuild_task_json: sqlOceanBaseJson(omitUndefinedFields(task)),
              rebuild_task_run_id: sqlOceanBaseBinary(task.runId),
              rebuild_task_step: task.step,
              rebuild_task_updated_at: sql<Date>`UTC_TIMESTAMP(3)`
            }
          : {
              rebuild_task_json: null,
              rebuild_task_run_id: null,
              rebuild_task_step: null,
              rebuild_task_updated_at: null
            }
      )
      .limit(1)
      .executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) > 0n;
  }

  async lockForIndexWrite({
    teamId,
    datasetId,
    vectorModelId,
    tx
  }: Parameters<DatasetRepository['lockForIndexWrite']>[0]): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.normalizeId(EntityIdStringSchema.parse(teamId));
    const normalizedDatasetId = this.normalizeId(EntityIdStringSchema.parse(datasetId));

    let query = executor
      .updateTable(DatasetTableName)
      .set({
        collection_permission_version: sql`${sql.ref('collection_permission_version')} + 1`
      })
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .where('rebuild_task_run_id', 'is', null);
    if (vectorModelId) {
      query = isValidEntityId(vectorModelId)
        ? query.where(
            sql<SqlBool>`(vector_model_id IS NULL OR vector_model_id_lower = ${sqlOceanBaseBinary(
              vectorModelId.toLowerCase()
            )})`
          )
        : query.where(
            sql<SqlBool>`(vector_model_id IS NULL OR CAST(vector_model_id AS BINARY) = ${sqlOceanBaseBinary(
              vectorModelId
            )})`
          );
    }
    const res = await query.limit(1).executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) > 0n;
  }

  async *iterateAutoSyncSchedules(ids?: readonly string[]) {
    const executor = this.readDb({ useReadReplica: false });
    if (ids !== undefined) {
      const validIds = toUniqueEntityIds(ids);
      if (validIds.length === 0) {
        return;
      }
      for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const rows = await executor
          .selectFrom(DatasetTableName)
          .select(['_id', 'next_sync_at'])
          .where('auto_sync', '=', 1)
          .where('delete_time', 'is', null)
          .where('_id', 'in', chunk)
          .execute();
        for (const row of this.parseList(
          rows.map((r) => ({ _id: r._id, nextSyncAt: r.next_sync_at })),
          DatasetSyncScheduleReadSchema
        )) {
          yield row;
        }
      }
      return;
    }

    let cursor: string | undefined;
    while (true) {
      let query = executor
        .selectFrom(DatasetTableName)
        .select(['_id', 'next_sync_at'])
        .where('auto_sync', '=', 1)
        .where('delete_time', 'is', null)
        .orderBy('_id', 'asc')
        .limit(AUTO_SYNC_BATCH_SIZE);
      if (cursor !== undefined) {
        query = query.where('_id', '>', cursor);
      }
      const rows = await query.execute();
      if (rows.length === 0) {
        break;
      }
      cursor = rows[rows.length - 1]!._id;
      for (const row of this.parseList(
        rows.map((r) => ({ _id: r._id, nextSyncAt: r.next_sync_at })),
        DatasetSyncScheduleReadSchema
      )) {
        yield row;
      }
      if (rows.length < AUTO_SYNC_BATCH_SIZE) {
        break;
      }
    }
  }

  async advanceAutoSync({
    datasetId,
    expected,
    next,
    tx
  }: {
    datasetId: string;
    expected: Date | null;
    next: Date;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validDatasetId = this.normalizeId(EntityIdStringSchema.parse(datasetId));
    const parsedExpected = PersistedDateSchema.nullable().parse(expected);
    const parsedNext = PersistedDateSchema.parse(next);

    let query = executor
      .updateTable(DatasetTableName)
      .set({ next_sync_at: parsedNext })
      .where('_id', '=', validDatasetId)
      .where('auto_sync', '=', 1)
      .where('delete_time', 'is', null);
    query =
      parsedExpected === null
        ? query.where('next_sync_at', 'is', null)
        : query.where('next_sync_at', '=', parsedExpected);
    const res = await query.limit(1).executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) === 1n;
  }

  bumpSyncScopeVersion({
    datasetId,
    teamId,
    tx
  }: { datasetId: string; teamId: string } & DbWriteOptions): Promise<DatasetSyncScopeDTO | null> {
    return this.bumpVersionAndSelect({
      datasetId,
      teamId,
      versionColumn: 'sync_scope_version',
      tx,
      selectAfter: async (executor, normalizedDatasetId, normalizedTeamId) => {
        const row = await executor
          .selectFrom(DatasetTableName)
          .select(['_id', 'sync_all'])
          .where('_id', '=', normalizedDatasetId)
          .where('team_id', '=', normalizedTeamId)
          .limit(1)
          .executeTakeFirst();
        return row
          ? this.parseNullable(
              { _id: row._id, syncAll: parseOceanBaseTinyIntBoolean(row.sync_all) },
              DatasetSyncScopeReadSchema
            )
          : null;
      }
    });
  }

  async listActiveIndexModelRefsByIds({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<
    DatasetIndexModelRefDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(datasetIds);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetIndexModelRefDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetTableName)
        .select(['_id', 'type', 'vector_model_id', 'vector_model'])
        .where('_id', 'in', chunk)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row._id,
            type: row.type,
            vectorModelId: row.vector_model_id,
            vectorModel: row.vector_model
          })),
          DatasetIndexModelRefReadSchema
        )
      );
    }
    return results;
  }

  async findActiveForEmbeddingSwitch({
    teamId,
    datasetId,
    excludeFolder = false,
    includeLegacyModelNames = true,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    excludeFolder?: boolean;
    includeLegacyModelNames?: boolean;
  } & DbReadOptions): Promise<DatasetEmbeddingSwitchDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    let query = executor
      .selectFrom(DatasetTableName)
      .select(
        includeLegacyModelNames
          ? EMBEDDING_SWITCH_WITH_LEGACY_COLUMNS
          : EMBEDDING_SWITCH_BATCH_COLUMNS
      )
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null);
    if (excludeFolder) {
      query = query.where('type', '!=', DatasetTypeEnum.folder);
    }
    const row = await query.limit(1).executeTakeFirst();
    if (!row) {
      return null;
    }
    return this.parseNullable(
      {
        _id: row._id,
        name: row.name,
        avatar: row.avatar,
        type: row.type,
        agentModelId: row.agent_model_id,
        vectorModelId: row.vector_model_id,
        vlmModelId: row.vlm_model_id,
        ...(includeLegacyModelNames && 'vector_model' in row
          ? { vectorModel: row.vector_model, vlmModel: row.vlm_model }
          : {})
      },
      DatasetEmbeddingSwitchReadSchema
    );
  }

  async updateEmbeddingModel({
    teamId,
    datasetId,
    excludeFolder = false,
    vectorModelId,
    disableImageIndex = false,
    modelIssues,
    tx
  }: Parameters<DatasetRepository['updateEmbeddingModel']>[0]): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return false;
    }
    const parsedIssues = DatasetModelIssueListWriteSchema.optional().parse(modelIssues);

    const applyUpdate = async (
      executor: Kysely<DatasetDatabase>,
      lockedChunkSettings?: unknown
    ) => {
      const updateSet: Record<string, unknown> = {
        vector_model_id: sqlOceanBaseUtf8Bin(vectorModelId)
      };
      if (disableImageIndex) {
        const currentSettings = parseOptionalJson(lockedChunkSettings);
        const nextSettings = isPlainRecord(currentSettings)
          ? { ...currentSettings, imageIndex: false }
          : { imageIndex: false };
        updateSet.chunk_settings_json = sqlOceanBaseJson(nextSettings);
      }
      if (parsedIssues !== undefined) {
        updateSet.model_issues_json =
          parsedIssues.length > 0 ? sqlOceanBaseJson(parsedIssues) : null;
      }

      let query = executor
        .updateTable(DatasetTableName)
        .set(updateSet)
        .where('_id', '=', normalizedDatasetId)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null);
      if (excludeFolder) {
        query = query.where('type', '!=', DatasetTypeEnum.folder);
      }
      const res = await query.limit(1).executeTakeFirst();
      return (res.numUpdatedRows ?? 0n) > 0n;
    };

    if (!disableImageIndex) {
      return applyUpdate(writeTx.executor);
    }

    return writeTx.run(async (activeExecutor) => {
      let lockQuery = activeExecutor
        .selectFrom(DatasetTableName)
        .select(['_id', 'chunk_settings_json'])
        .where('_id', '=', normalizedDatasetId)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null);
      if (excludeFolder) {
        lockQuery = lockQuery.where('type', '!=', DatasetTypeEnum.folder);
      }
      const current = await lockQuery.forUpdate().limit(1).executeTakeFirst();
      if (!current) {
        return false;
      }
      return applyUpdate(activeExecutor, current.chunk_settings_json);
    });
  }

  private async *iterateByModelChunksPaged<TRow extends { _id: string }>({
    lowerModelIds,
    pageSize = MODEL_SCAN_BATCH_SIZE,
    fetchPage
  }: {
    lowerModelIds: readonly Buffer[];
    pageSize?: number;
    fetchPage: (chunk: Buffer[], afterId: string | undefined, pageSize: number) => Promise<TRow[]>;
  }): AsyncGenerator<TRow> {
    const chunks = chunkOceanBaseByParamBudget({
      items: lowerModelIds,
      estimateParams: () => 3,
      maxParams: DEFAULT_OCEANBASE_MAX_BIND_PARAMS
    });
    if (chunks.length === 0) {
      return;
    }
    if (chunks.length === 1) {
      const chunk = chunks[0]!;
      let cursor: string | undefined;
      while (true) {
        const rows = await fetchPage(chunk, cursor, pageSize);
        if (rows.length === 0) break;
        cursor = rows[rows.length - 1]!._id;
        yield* rows;
        if (rows.length < pageSize) break;
      }
      return;
    }

    // 多分片 k-way 有界归并：按 _id 升序流式输出并实时去重，避免把全量命中行缓存在内存中。
    type StreamState = {
      chunk: Buffer[];
      cursor: string | undefined;
      buffer: TRow[];
      idx: number;
      done: boolean;
    };
    const streams: StreamState[] = chunks.map((chunk) => ({
      chunk,
      cursor: undefined,
      buffer: [],
      idx: 0,
      done: false
    }));
    const refill = async (s: StreamState): Promise<void> => {
      if (s.done || s.idx < s.buffer.length) return;
      const rows = await fetchPage(s.chunk, s.cursor, pageSize);
      if (rows.length === 0) {
        s.done = true;
        return;
      }
      s.cursor = rows[rows.length - 1]!._id;
      s.buffer = rows;
      s.idx = 0;
      if (rows.length < pageSize) {
        s.done = true;
      }
    };

    for (const s of streams) {
      await refill(s);
    }

    let lastYieldedId: string | undefined;
    while (true) {
      let minStream: StreamState | undefined;
      for (const s of streams) {
        if (s.idx >= s.buffer.length) continue;
        const head = s.buffer[s.idx]!;
        if (
          minStream === undefined ||
          compareOceanBaseUtf8(head._id, minStream.buffer[minStream.idx]!._id) < 0
        ) {
          minStream = s;
        }
      }
      if (minStream === undefined) break;
      const row = minStream.buffer[minStream.idx++]!;
      if (minStream.idx >= minStream.buffer.length && !minStream.done) {
        await refill(minStream);
      }
      if (lastYieldedId !== undefined && row._id === lastYieldedId) {
        continue;
      }
      lastYieldedId = row._id;
      yield row;
    }
  }

  async *iterateModelReferences({
    teamId,
    modelIds,
    sortById,
    tx,
    useReadReplica
  }: {
    teamId: string;
    modelIds?: readonly string[];
    sortById?: boolean;
  } & DbReadOptions): AsyncGenerator<DatasetModelReferenceSlotRowDTO> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return;
    }
    if (modelIds !== undefined) {
      const lowerModelIds = normalizeLowerModelIds(modelIds);
      if (lowerModelIds.length === 0) {
        return;
      }
      // iterateByModelChunksPaged 恒按 _id ASC 有界流式归并，天然满足 sortById。
      void sortById;
      for await (const raw of this.iterateByModelChunksPaged({
        lowerModelIds,
        fetchPage: (chunk, afterId, pageSize) => {
          let query = executor
            .selectFrom(DatasetTableName)
            .select(MODEL_REF_COLUMNS)
            .where('team_id', '=', normalizedTeamId)
            .where('delete_time', 'is', null)
            .where('type', '!=', DatasetTypeEnum.folder)
            .where((eb) =>
              eb.or([
                eb('vector_model_id_lower', 'in', chunk),
                eb('agent_model_id_lower', 'in', chunk),
                eb('vlm_model_id_lower', 'in', chunk)
              ])
            )
            .orderBy('_id', 'asc')
            .limit(pageSize);
          if (afterId !== undefined) {
            query = query.where('_id', '>', afterId);
          }
          return query.execute();
        }
      })) {
        const parsed = toModelReferenceSlotRow(raw);
        if (parsed !== null) {
          yield parsed;
        }
      }
      return;
    }

    let cursor: string | undefined;
    while (true) {
      let query = executor
        .selectFrom(DatasetTableName)
        .select(MODEL_REF_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .where('type', '!=', DatasetTypeEnum.folder)
        .orderBy('_id', 'asc')
        .limit(MODEL_SCAN_BATCH_SIZE);
      if (cursor !== undefined) {
        query = query.where('_id', '>', cursor);
      }
      const rows = await query.execute();
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1]!._id;
      for (const raw of rows) {
        const parsed = toModelReferenceSlotRow(raw);
        if (parsed !== null) {
          yield parsed;
        }
      }
      if (rows.length < MODEL_SCAN_BATCH_SIZE) break;
    }
  }

  async *iterateModelReplacementRows({
    teamId,
    modelIds,
    tx,
    useReadReplica
  }: Parameters<
    DatasetRepository['iterateModelReplacementRows']
  >[0]): AsyncGenerator<DatasetModelReplacementRowDTO> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return;
    }
    if (modelIds !== undefined) {
      const lowerModelIds = normalizeLowerModelIds(modelIds);
      if (lowerModelIds.length === 0) {
        return;
      }
      for await (const raw of this.iterateByModelChunksPaged({
        lowerModelIds,
        fetchPage: (chunk, afterId, pageSize) => {
          let query = executor
            .selectFrom(DatasetTableName)
            .select(MODEL_REPLACEMENT_COLUMNS)
            .where('team_id', '=', normalizedTeamId)
            .where('delete_time', 'is', null)
            .where('type', '!=', DatasetTypeEnum.folder)
            .where((eb) =>
              eb.or([
                eb('vector_model_id_lower', 'in', chunk),
                eb('agent_model_id_lower', 'in', chunk),
                eb('vlm_model_id_lower', 'in', chunk)
              ])
            )
            .orderBy('_id', 'asc')
            .limit(pageSize);
          if (afterId !== undefined) {
            query = query.where('_id', '>', afterId);
          }
          return query.execute();
        }
      })) {
        const parsed = toModelReplacementRow(raw);
        if (parsed !== null) {
          yield parsed;
        }
      }
      return;
    }

    let cursor: string | undefined;
    while (true) {
      let query = executor
        .selectFrom(DatasetTableName)
        .select(MODEL_REPLACEMENT_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .where('type', '!=', DatasetTypeEnum.folder)
        .orderBy('_id', 'asc')
        .limit(MODEL_SCAN_BATCH_SIZE);
      if (cursor !== undefined) {
        query = query.where('_id', '>', cursor);
      }
      const rows = await query.execute();
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1]!._id;
      for (const raw of rows) {
        const parsed = toModelReplacementRow(raw);
        if (parsed !== null) {
          yield parsed;
        }
      }
      if (rows.length < MODEL_SCAN_BATCH_SIZE) break;
    }
  }

  async findModelReplacementRow({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
  } & DbReadOptions): Promise<DatasetModelReplacementRowDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetTableName)
      .select(MODEL_REPLACEMENT_COLUMNS)
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .where('type', '!=', DatasetTypeEnum.folder)
      .limit(1)
      .executeTakeFirst();
    return row ? toModelReplacementRow(row) : null;
  }

  async updateLanguageModelReferences({
    teamId,
    datasetId,
    expected,
    next,
    modelIssues,
    tx
  }: Parameters<DatasetRepository['updateLanguageModelReferences']>[0]): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return false;
    }

    const updateSet: Record<string, unknown> = {};
    if (next.agentModelId !== undefined) {
      updateSet.agent_model_id =
        next.agentModelId !== null ? sqlOceanBaseUtf8Bin(next.agentModelId) : null;
    }
    if (next.vlmModelId !== undefined) {
      updateSet.vlm_model_id =
        next.vlmModelId !== null ? sqlOceanBaseUtf8Bin(next.vlmModelId) : null;
    }
    if (Object.keys(updateSet).length === 0) {
      return false;
    }
    const parsedIssues = DatasetModelIssueListWriteSchema.optional().parse(modelIssues);
    if (parsedIssues !== undefined) {
      updateSet.model_issues_json = parsedIssues.length > 0 ? sqlOceanBaseJson(parsedIssues) : null;
    }

    let query = executor
      .updateTable(DatasetTableName)
      .set(updateSet)
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .where('type', '!=', DatasetTypeEnum.folder)
      .where(buildModelSlotCasSql('agent_model_id', expected.agentModelId))
      .where(buildModelSlotCasSql('vlm_model_id', expected.vlmModelId));
    if (expected.vectorModelId !== undefined) {
      query = query.where(buildModelSlotCasSql('vector_model_id', expected.vectorModelId));
    }
    const res = await query.limit(1).executeTakeFirst();
    return (res.numChangedRows ?? 0n) === 1n;
  }

  async listModelIssueCandidates({
    teamId,
    tx,
    useReadReplica
  }: Parameters<DatasetRepository['listModelIssueCandidates']>[0]): Promise<
    DatasetModelIssueCandidateDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const validTeamId = EntityIdStringSchema.parse(teamId);

    const rows = await executor
      .selectFrom(DatasetTableName)
      .select(MODEL_ISSUE_CANDIDATE_COLUMNS)
      .where('team_id', '=', validTeamId)
      .where('has_model_issues', '=', 1)
      .where('delete_time', 'is', null)
      .where('type', '!=', DatasetTypeEnum.folder)
      .orderBy('update_time', 'desc')
      .orderBy('_id', 'desc')
      .execute();

    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        tmbId: row.tmb_id,
        name: row.name,
        avatar: row.avatar,
        type: row.type,
        parentId: row.parent_id,
        inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission),
        updateTime: row.update_time,
        apiDatasetServer: parseOptionalJson(row.api_dataset_server_json),
        modelIssues: parseOptionalJson(row.model_issues_json)
      })),
      DatasetModelIssueCandidateReadSchema
    );
  }

  async findModelIssueScanPage({
    teamId,
    afterDatasetId,
    modelIds,
    existingOnly,
    limit
  }: Parameters<DatasetRepository['findModelIssueScanPage']>[0]): Promise<
    DatasetModelIssueScanRowDTO[]
  > {
    const executor = this.readDb({ useReadReplica: false });
    const validTeamId = teamId !== undefined ? EntityIdStringSchema.parse(teamId) : undefined;
    const validAfterId = afterDatasetId ? EntityIdStringSchema.parse(afterDatasetId) : undefined;
    if (modelIds.length === 0) {
      return [];
    }
    // 对齐 MongoDB 原生游标 `.limit(n)` 语义：0 表示不限条数（按有界批大小游标全扫），负数取绝对值。
    const truncatedLimit = Number.isFinite(limit) ? Math.trunc(limit) : 0;
    const effectiveLimit = truncatedLimit === 0 ? undefined : Math.abs(truncatedLimit);

    const buildBase = (afterIdOverride?: string) => {
      let q = executor
        .selectFrom(DatasetTableName)
        .select(MODEL_ISSUE_SCAN_COLUMNS)
        .where('delete_time', 'is', null)
        .where('type', '!=', DatasetTypeEnum.folder);
      if (validTeamId !== undefined) {
        q = q.where('team_id', '=', validTeamId);
      }
      const effectiveAfter = afterIdOverride ?? validAfterId;
      if (effectiveAfter !== undefined) {
        q = q.where('_id', '>', effectiveAfter);
      }
      return q;
    };

    type ModelIssueScanRawRow = Pick<
      DatasetSelectableRow,
      | '_id'
      | 'agent_model_id'
      | 'vlm_model_id'
      | 'vector_model_id'
      | 'team_id'
      | 'model_issues_json'
    >;

    const collectExistingOnly = async (): Promise<ModelIssueScanRawRow[]> => {
      if (effectiveLimit !== undefined && effectiveLimit <= MODEL_SCAN_BATCH_SIZE) {
        return buildBase()
          .where('has_model_issues', '=', 1)
          .where(
            sql<SqlBool>`JSON_OVERLAPS(JSON_EXTRACT(${sql.ref('model_issues_json')}, '$[*].modelId'), ${sqlOceanBaseJson([...modelIds])})`
          )
          .orderBy('_id', 'asc')
          .limit(effectiveLimit)
          .execute();
      }
      const out: ModelIssueScanRawRow[] = [];
      let cursor = validAfterId;
      while (effectiveLimit === undefined || out.length < effectiveLimit) {
        const take =
          effectiveLimit === undefined
            ? MODEL_SCAN_BATCH_SIZE
            : Math.min(MODEL_SCAN_BATCH_SIZE, effectiveLimit - out.length);
        const batch = await buildBase(cursor)
          .where('has_model_issues', '=', 1)
          .where(
            sql<SqlBool>`JSON_OVERLAPS(JSON_EXTRACT(${sql.ref('model_issues_json')}, '$[*].modelId'), ${sqlOceanBaseJson([...modelIds])})`
          )
          .orderBy('_id', 'asc')
          .limit(take)
          .execute();
        if (batch.length === 0) break;
        cursor = batch[batch.length - 1]!._id;
        out.push(...batch);
        if (batch.length < take) break;
      }
      return out;
    };

    const rows: ModelIssueScanRawRow[] = existingOnly
      ? await collectExistingOnly()
      : await (async (): Promise<ModelIssueScanRawRow[]> => {
          const lowerModelIds = normalizeLowerModelIds(modelIds);
          if (lowerModelIds.length === 0) return [];
          const out: ModelIssueScanRawRow[] = [];
          const pageSize =
            effectiveLimit !== undefined
              ? Math.min(MODEL_SCAN_BATCH_SIZE, effectiveLimit)
              : MODEL_SCAN_BATCH_SIZE;
          for await (const row of this.iterateByModelChunksPaged({
            lowerModelIds,
            pageSize,
            fetchPage: (chunk, afterId, size) =>
              buildBase(afterId)
                .where((eb) =>
                  eb.or([
                    eb('vector_model_id_lower', 'in', chunk),
                    eb('agent_model_id_lower', 'in', chunk),
                    eb('vlm_model_id_lower', 'in', chunk)
                  ])
                )
                .orderBy('_id', 'asc')
                .limit(size)
                .execute()
          })) {
            out.push(row);
            if (effectiveLimit !== undefined && out.length >= effectiveLimit) {
              break;
            }
          }
          return out;
        })();

    return rows.flatMap((raw) => {
      const slots = toModelReferenceSlotRow(raw);
      if (!slots || !isValidEntityId(raw.team_id)) return [];
      const parsedIssues = DatasetModelIssueSchema.array()
        .nullish()
        .parse(parseOptionalJson(raw.model_issues_json));
      return [
        {
          ...slots,
          teamId: normalizeEntityId(raw.team_id),
          modelIssues: parsedIssues ?? undefined
        }
      ];
    });
  }

  async updateModelIssuesIfCurrent({
    expected,
    handledModelIds,
    issues,
    existingOnly
  }: Parameters<DatasetRepository['updateModelIssuesIfCurrent']>[0]): Promise<void> {
    const writeTx = this.prepareWriteTx(undefined);
    const validId = EntityIdStringSchema.parse(expected._id);
    const validTeamId = EntityIdStringSchema.parse(expected.teamId);
    const parsedIssues = DatasetModelIssueListWriteSchema.parse(issues);
    const handledSet = new Set(handledModelIds);

    await writeTx.run(async (activeExecutor) => {
      const row = await activeExecutor
        .selectFrom(DatasetTableName)
        .select(['_id', 'model_issues_json'])
        .where('_id', '=', validId)
        .where('team_id', '=', validTeamId)
        .where('delete_time', 'is', null)
        .where(buildModelSlotCasSql('agent_model_id', expected.agentModelIdCas))
        .where(buildModelSlotCasSql('vlm_model_id', expected.vlmModelIdCas))
        .where(buildModelSlotCasSql('vector_model_id', expected.vectorModelIdCas))
        .forUpdate()
        .limit(1)
        .executeTakeFirst();
      if (!row) {
        return;
      }

      const rawCurrent = parseOptionalJson(row.model_issues_json);
      const currentList = Array.isArray(rawCurrent)
        ? rawCurrent.filter((item): item is Record<string, unknown> => isPlainRecord(item))
        : [];
      const kept = currentList.filter((item) => !handledSet.has(String(item.modelId ?? '')));
      const replacements = existingOnly
        ? parsedIssues.filter((next) =>
            currentList.some(
              (curr) => next.modelId === curr.modelId && (next.slot ?? null) === (curr.slot ?? null)
            )
          )
        : parsedIssues;
      const merged = [...kept, ...replacements];

      await activeExecutor
        .updateTable(DatasetTableName)
        .set({ model_issues_json: merged.length > 0 ? sqlOceanBaseJson(merged) : null })
        .where('_id', '=', validId)
        .where('team_id', '=', validTeamId)
        .limit(1)
        .executeTakeFirst();
    });
  }

  async findActiveVectorData({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
  } & DbReadOptions): Promise<DatasetVectorDataRowDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetTableName)
      .select(['_id', 'vector_data_json'])
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return row
      ? this.parseNullable(
          { _id: row._id, vectorData: mapVectorDataColumn(row.vector_data_json) },
          DatasetVectorDataRowReadSchema
        )
      : null;
  }

  async listActiveVectorDataByIds({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<
    DatasetVectorDataRowDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(datasetIds);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetVectorDataRowDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetTableName)
        .select(['_id', 'vector_data_json'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row._id,
            vectorData: mapVectorDataColumn(row.vector_data_json)
          })),
          DatasetVectorDataRowReadSchema
        )
      );
    }
    return results;
  }

  async updateVectorIndexState({
    teamId,
    datasetId,
    field,
    state,
    expectedCheckedAt,
    checkedAt,
    tx
  }: {
    teamId: string;
    datasetId: string;
    field: DatasetVectorIndexField;
    state: DatasetVectorIndexState;
    expectedCheckedAt?: Date;
    checkedAt?: Date;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsedField = DatasetVectorIndexFieldSchema.parse(field);
    const parsedState = DatasetVectorIndexStateWriteSchema.parse(state);
    const parsedCheckedAt =
      checkedAt !== undefined ? PersistedDateSchema.parse(checkedAt) : new Date();
    const parsedExpectedCheckedAt =
      expectedCheckedAt !== undefined ? PersistedDateSchema.parse(expectedCheckedAt) : undefined;
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return false;
    }

    return writeTx.run(async (activeExecutor) => {
      const row = await activeExecutor
        .selectFrom(DatasetTableName)
        .select(['_id', 'vector_data_json'])
        .where('_id', '=', normalizedDatasetId)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .forUpdate()
        .limit(1)
        .executeTakeFirst();
      if (!row) {
        return false;
      }

      const raw = parseOptionalJson(row.vector_data_json);
      const current: Record<string, unknown> = isPlainRecord(raw) ? { ...raw } : {};
      const checkedAtKey = `${parsedField}CheckedAt`;

      if (parsedState === 'pending') {
        const curState = current[parsedField];
        if (
          curState === 'ready' ||
          curState === 'building' ||
          curState === 'removing' ||
          curState === 'pending'
        ) {
          return false;
        }
        const curCheckedRaw = current[checkedAtKey];
        const curCheckedMs =
          curCheckedRaw === undefined || curCheckedRaw === null
            ? null
            : new Date(String(curCheckedRaw)).getTime();
        const expectedMs =
          parsedExpectedCheckedAt !== undefined ? parsedExpectedCheckedAt.getTime() : null;
        if (curCheckedMs !== expectedMs) {
          return false;
        }
      }

      current[parsedField] = parsedState;
      current[checkedAtKey] = parsedCheckedAt;
      await activeExecutor
        .updateTable(DatasetTableName)
        .set({ vector_data_json: serializeVectorData(current) })
        .where('_id', '=', normalizedDatasetId)
        .where('team_id', '=', normalizedTeamId)
        .limit(1)
        .executeTakeFirst();
      return true;
    });
  }

  async create({
    data,
    tx
  }: { data: CreateDatasetWriteInput } & DbWriteOptions): Promise<DatasetDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CreateDatasetWriteSchema.parse(data);
    const id = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();
    const teamId = this.normalizeId(parsed.teamId);
    const tmbId = this.normalizeId(parsed.tmbId);
    const parentId = parsed.parentId ? this.normalizeId(parsed.parentId) : null;
    const ancestorIds =
      parsed.ancestorIds !== undefined
        ? parsed.ancestorIds.map((item) => this.normalizeId(item))
        : undefined;
    const now = new Date();
    const createTime = parsed.createTime ?? now;
    const updateTime = parsed.updateTime ?? now;
    const nextSyncAt = parsed.autoSync ? new Date(Date.now() + datasetSyncIntervalMs) : null;

    // 先构建纯值行（零 RawBuilder），再从中派生字节/JSON 绑定写库参数，保证返回 DTO 与落库字节严格一致。
    const returnRow = {
      _id: id,
      parent_id: parentId,
      ancestor_ids_json: ancestorIds ?? null,
      user_id: null,
      team_id: teamId,
      tmb_id: tmbId,
      type: parsed.type ?? DatasetTypeEnum.dataset,
      avatar: parsed.avatar ?? null,
      name: parsed.name,
      intro: parsed.intro ?? '',
      create_time: createTime,
      update_time: updateTime,
      vector_model: parsed.vectorModel ?? null,
      vector_model_id: parsed.vectorModelId ?? null,
      agent_model: parsed.agentModel ?? null,
      agent_model_id: parsed.agentModelId ?? null,
      vlm_model: parsed.vlmModel ?? null,
      vlm_model_id: parsed.vlmModelId ?? null,
      model_issues_json: parsed.modelIssues?.length ? parsed.modelIssues : null,
      website_config_json: parsed.websiteConfig ?? null,
      website_rebuild_pending: null,
      chunk_settings_json: parsed.chunkSettings ?? null,
      sangfor_file_parse_config_json: parsed.sangforFileParseConfig ?? null,
      inherit_permission:
        parsed.inheritPermission === undefined ? 1 : parsed.inheritPermission ? 1 : 0,
      collection_permission_enabled: parsed.collectionPermissionEnabled ? 1 : 0,
      collection_permission_task_enable: null,
      collection_permission_task_run_id: null,
      collection_permission_task_step: null,
      collection_permission_task_json: null,
      collection_permission_task_updated_at: null,
      collection_permission_version: 0,
      sync_scope_version: 0,
      vector_data_json: null,
      api_dataset_server_json: parsed.apiDatasetServer ?? null,
      external_dataset_config_json: parsed.externalDatasetConfig ?? null,
      external_plugin_id_hash: computeExternalPluginIdHash(parsed.externalDatasetConfig?.pluginId),
      delete_time: parsed.deleteTime ?? null,
      auto_sync: parsed.autoSync === undefined ? null : parsed.autoSync ? 1 : 0,
      next_sync_at: nextSyncAt,
      sync_all: parsed.syncAll ? 1 : 0,
      external_read_url: parsed.externalReadUrl ?? null,
      default_permission: null,
      api_server_json: null,
      feishu_server_json: null,
      yuque_server_json: null,
      dingtalk_server_json: null
    };

    const rowData = {
      ...returnRow,
      ancestor_ids_json:
        returnRow.ancestor_ids_json !== null ? sqlOceanBaseJson(returnRow.ancestor_ids_json) : null,
      avatar: sqlOceanBaseNullableUtf8Bin(returnRow.avatar),
      name: sqlOceanBaseUtf8Bin(returnRow.name),
      intro: sqlOceanBaseUtf8Bin(returnRow.intro),
      vector_model: sqlOceanBaseNullableUtf8Bin(returnRow.vector_model),
      vector_model_id: sqlOceanBaseNullableUtf8Bin(returnRow.vector_model_id),
      agent_model: sqlOceanBaseNullableUtf8Bin(returnRow.agent_model),
      agent_model_id: sqlOceanBaseNullableUtf8Bin(returnRow.agent_model_id),
      vlm_model: sqlOceanBaseNullableUtf8Bin(returnRow.vlm_model),
      vlm_model_id: sqlOceanBaseNullableUtf8Bin(returnRow.vlm_model_id),
      model_issues_json:
        returnRow.model_issues_json !== null ? sqlOceanBaseJson(returnRow.model_issues_json) : null,
      website_config_json: serializeJsonOrNull(parsed.websiteConfig),
      chunk_settings_json: serializeJsonOrNull(parsed.chunkSettings),
      sangfor_file_parse_config_json: serializeJsonOrNull(parsed.sangforFileParseConfig),
      api_dataset_server_json: serializeJsonOrNull(parsed.apiDatasetServer),
      external_dataset_config_json: serializeJsonOrNull(parsed.externalDatasetConfig),
      external_read_url: sqlOceanBaseNullableUtf8Bin(returnRow.external_read_url)
    };

    const insertRow = async (executor: Kysely<DatasetDatabase>) => {
      await this.withUniqueConflict(
        () => executor.insertInto(DatasetTableName).values(rowData).execute(),
        { table: DatasetTableName }
      );
    };

    if (ancestorIds !== undefined && ancestorIds.length > 0) {
      return writeTx.run(async (activeExecutor, activeTx) => {
        await insertRow(activeExecutor);
        await this.replaceAncestorsForDataset({
          executor: activeExecutor,
          tx: activeTx,
          teamId,
          datasetId: id,
          ancestorIds
        });
        return this.parseRow(this.mapFullRow(returnRow));
      });
    }
    await insertRow(writeTx.executor);
    return this.parseRow(this.mapFullRow(returnRow));
  }

  async consumeWebsiteRebuild({
    datasetId,
    teamId,
    updateTime,
    tx
  }: Parameters<DatasetRepository['consumeWebsiteRebuild']>[0]): Promise<boolean> {
    const executor = this.db(tx);
    const validDatasetId = EntityIdStringSchema.parse(datasetId);
    const validTeamId = EntityIdStringSchema.parse(teamId);
    const res = await executor
      .updateTable(DatasetTableName)
      .set({ website_rebuild_pending: null })
      .where('_id', '=', validDatasetId)
      .where('team_id', '=', validTeamId)
      .where('type', '=', DatasetTypeEnum.websiteDataset)
      .where('delete_time', 'is', null)
      .where('website_rebuild_pending', '=', 1)
      .where('update_time', '=', updateTime)
      .limit(1)
      .executeTakeFirst();
    return (res.numChangedRows ?? 0n) === 1n;
  }

  async updateConfigById({
    id,
    data,
    tx
  }: {
    id: string;
    data: UpdateDatasetConfigWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateDatasetConfigWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const buildUpdateSet = (currentApiServer?: unknown): Record<string, unknown> => {
      const updateSet: Record<string, unknown> = {
        update_time: parsed.updateTime ?? new Date()
      };
      if (parsed.name !== undefined) updateSet.name = sqlOceanBaseUtf8Bin(parsed.name);
      if (parsed.avatar !== undefined)
        updateSet.avatar = sqlOceanBaseNullableUtf8Bin(parsed.avatar);
      if (parsed.intro !== undefined) updateSet.intro = sqlOceanBaseUtf8Bin(parsed.intro);
      if (parsed.agentModelId !== undefined) {
        updateSet.agent_model_id = sqlOceanBaseNullableUtf8Bin(parsed.agentModelId);
      }
      if (parsed.clearVlmModel) {
        updateSet.vlm_model_id = null;
        updateSet.vlm_model = null;
      } else if (parsed.vlmModelId !== undefined) {
        updateSet.vlm_model_id = sqlOceanBaseNullableUtf8Bin(parsed.vlmModelId);
      }
      if (parsed.websiteConfig !== undefined) {
        updateSet.website_config_json = sqlOceanBaseJson(parsed.websiteConfig);
      }
      if (parsed.chunkSettings !== undefined) {
        updateSet.chunk_settings_json = sqlOceanBaseJson(parsed.chunkSettings);
      }
      if (parsed.websiteRebuildPending) {
        updateSet.website_rebuild_pending = 1;
      }
      if (parsed.externalReadUrl !== undefined) {
        updateSet.external_read_url = sqlOceanBaseNullableUtf8Bin(parsed.externalReadUrl);
      }
      if (parsed.autoSync !== undefined) {
        updateSet.auto_sync = parsed.autoSync ? 1 : 0;
        updateSet.next_sync_at = parsed.autoSync
          ? new Date(Date.now() + datasetSyncIntervalMs)
          : null;
      }
      if (parsed.syncAll !== undefined) {
        updateSet.sync_all = parsed.syncAll ? 1 : 0;
      }
      if (parsed.sangforFileParseConfig !== undefined) {
        updateSet.sangfor_file_parse_config_json = sqlOceanBaseJson(parsed.sangforFileParseConfig);
      }
      if (parsed.modelIssues !== undefined) {
        updateSet.model_issues_json =
          parsed.modelIssues.length > 0 ? sqlOceanBaseJson(parsed.modelIssues) : null;
      }
      if (parsed.apiDatasetServerPatch !== undefined) {
        const parsedCurrent = parseOptionalJson(currentApiServer);
        const base = isPlainRecord(parsedCurrent) ? parsedCurrent : {};
        const merged = applyNestedServerPatch(base, parsed.apiDatasetServerPatch);
        updateSet.api_dataset_server_json = sqlOceanBaseJson(merged);
      }
      if (parsed.externalDatasetConfig !== undefined) {
        updateSet.external_dataset_config_json = sqlOceanBaseJson(parsed.externalDatasetConfig);
        updateSet.external_plugin_id_hash = computeExternalPluginIdHash(
          parsed.externalDatasetConfig.pluginId
        );
      }
      return updateSet;
    };

    if (parsed.apiDatasetServerPatch === undefined) {
      const res = await writeTx.executor
        .updateTable(DatasetTableName)
        .set(buildUpdateSet())
        .where('_id', '=', normalizedId)
        .limit(1)
        .executeTakeFirst();
      return (res.numUpdatedRows ?? 0n) > 0n;
    }

    return writeTx.run(async (activeExecutor) => {
      const current = await activeExecutor
        .selectFrom(DatasetTableName)
        .select(['_id', 'api_dataset_server_json'])
        .where('_id', '=', normalizedId)
        .forUpdate()
        .limit(1)
        .executeTakeFirst();
      if (!current) {
        return false;
      }
      const res = await activeExecutor
        .updateTable(DatasetTableName)
        .set(buildUpdateSet(current.api_dataset_server_json))
        .where('_id', '=', normalizedId)
        .limit(1)
        .executeTakeFirst();
      return (res.numUpdatedRows ?? 0n) > 0n;
    });
  }

  async moveById({
    id,
    parentId,
    ancestorIds,
    inheritPermission,
    updateTime,
    tx
  }: {
    id: string;
    parentId: string | null;
    ancestorIds?: readonly string[];
    inheritPermission?: boolean;
    updateTime?: Date;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }
    const normalizedParentId =
      parentId !== null ? this.normalizeId(EntityIdStringSchema.parse(parentId)) : null;
    const normalizedAncestors =
      ancestorIds !== undefined
        ? ancestorIds.map((item) => this.normalizeId(EntityIdStringSchema.parse(item)))
        : undefined;
    const nextUpdateTime =
      updateTime !== undefined ? PersistedDateSchema.parse(updateTime) : new Date();

    const updateSet: Record<string, unknown> = {
      parent_id: normalizedParentId,
      update_time: nextUpdateTime
    };
    if (normalizedAncestors !== undefined) {
      updateSet.ancestor_ids_json = sqlOceanBaseJson(normalizedAncestors);
    }
    if (inheritPermission !== undefined) {
      updateSet.inherit_permission = inheritPermission ? 1 : 0;
    }

    if (normalizedAncestors === undefined) {
      const res = await writeTx.executor
        .updateTable(DatasetTableName)
        .set(updateSet)
        .where('_id', '=', normalizedId)
        .limit(1)
        .executeTakeFirst();
      return (res.numUpdatedRows ?? 0n) > 0n;
    }

    return writeTx.run(async (activeExecutor, activeTx) => {
      const existing = await activeExecutor
        .selectFrom(DatasetTableName)
        .select(['_id', 'team_id'])
        .where('_id', '=', normalizedId)
        .forUpdate()
        .limit(1)
        .executeTakeFirst();
      if (!existing) {
        return false;
      }
      await activeExecutor
        .updateTable(DatasetTableName)
        .set(updateSet)
        .where('_id', '=', normalizedId)
        .limit(1)
        .executeTakeFirst();
      await this.replaceAncestorsForDataset({
        executor: activeExecutor,
        tx: activeTx,
        teamId: existing.team_id,
        datasetId: normalizedId,
        ancestorIds: normalizedAncestors
      });
      return true;
    });
  }

  async bulkUpdateFolderAncestorIds({
    teamId,
    updates,
    tx
  }: {
    teamId: string;
    updates: readonly { id: string; ancestorIds: readonly string[] }[];
  } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || updates.length === 0) {
      return;
    }

    const validUpdates: Array<{ id: string; ancestorIds: string[] }> = [];
    for (const item of updates) {
      const folderId = this.tryNormalizeId(item.id);
      if (folderId === null) continue;
      validUpdates.push({
        id: folderId,
        ancestorIds: item.ancestorIds.map((anc) =>
          this.normalizeId(EntityIdStringSchema.parse(anc))
        )
      });
    }
    if (validUpdates.length === 0) {
      return;
    }

    await writeTx.run(async (activeExecutor, activeTx) => {
      for (const item of validUpdates) {
        const res = await activeExecutor
          .updateTable(DatasetTableName)
          .set({ ancestor_ids_json: sqlOceanBaseJson(item.ancestorIds) })
          .where('_id', '=', item.id)
          .where('team_id', '=', normalizedTeamId)
          .where('type', '=', DatasetTypeEnum.folder)
          .limit(1)
          .executeTakeFirst();
        if ((res.numUpdatedRows ?? 0n) > 0n) {
          await this.replaceAncestorsForDataset({
            executor: activeExecutor,
            tx: activeTx,
            teamId: normalizedTeamId,
            datasetId: item.id,
            ancestorIds: item.ancestorIds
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
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedId === null || normalizedTeamId === null) {
      return false;
    }

    let query = executor
      .updateTable(DatasetTableName)
      .set({ inherit_permission: inheritPermission ? 1 : 0 })
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }
    const res = await query.limit(1).executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) > 0n;
  }

  async setCollectionPermissionEnabled({
    datasetId,
    enabled,
    tx
  }: { datasetId: string; enabled: boolean } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedDatasetId === null) {
      return false;
    }

    const res = await executor
      .updateTable(DatasetTableName)
      .set({ collection_permission_enabled: enabled ? 1 : 0 })
      .where('_id', '=', normalizedDatasetId)
      .where('collection_permission_task_json', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) > 0n;
  }

  async updateSyncScope({
    teamId,
    datasetId,
    syncAll,
    tx
  }: {
    teamId: string;
    datasetId: string;
    syncAll?: boolean;
  } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return;
    }

    await executor
      .updateTable(DatasetTableName)
      .set({
        ...(syncAll !== undefined ? { sync_all: syncAll ? 1 : 0 } : {}),
        sync_scope_version: sql`${sql.ref('sync_scope_version')} + 1`
      })
      .where('_id', '=', normalizedDatasetId)
      .where('team_id', '=', normalizedTeamId)
      .limit(1)
      .executeTakeFirst();
  }

  async setAutoSync({
    datasetId,
    autoSync,
    tx
  }: { datasetId: string; autoSync: boolean } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedDatasetId === null) {
      return false;
    }

    const res = await executor
      .updateTable(DatasetTableName)
      .set({
        auto_sync: autoSync ? 1 : 0,
        next_sync_at: autoSync ? new Date(Date.now() + datasetSyncIntervalMs) : null
      })
      .where('_id', '=', normalizedDatasetId)
      .limit(1)
      .executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) > 0n;
  }

  async listTransferItemsByOwner({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: { teamId: string; tmbId: string } & DbReadOptions): Promise<DatasetTransferItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetTableName)
      .select(['_id', 'name', 'type', 'delete_time'])
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .execute();
    // 成员离职资产交接必须逐行 Fail-Fast，避免静默漏转归属知识库。
    return rows.map((row) =>
      this.parseRow(
        {
          _id: row._id,
          name: row.name,
          type: row.type,
          deleteTime: row.delete_time
        },
        DatasetTransferItemReadSchema
      )
    );
  }

  async transferOwnerById({
    id,
    teamId,
    fromTmbId,
    newOwnerTmbId,
    inheritPermission,
    tx
  }: {
    id: string;
    teamId?: string;
    fromTmbId?: string;
    newOwnerTmbId: string;
    inheritPermission?: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const normalizedFromId = fromTmbId !== undefined ? this.tryNormalizeId(fromTmbId) : undefined;
    if (normalizedId === null || normalizedTeamId === null || normalizedFromId === null) {
      return false;
    }
    const validNewOwnerId = this.normalizeId(EntityIdStringSchema.parse(newOwnerTmbId));

    let query = executor
      .updateTable(DatasetTableName)
      .set({
        tmb_id: validNewOwnerId,
        ...(inheritPermission !== undefined
          ? { inherit_permission: inheritPermission ? 1 : 0 }
          : {})
      })
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }
    if (normalizedFromId !== undefined) {
      query = query.where('tmb_id', '=', normalizedFromId);
    }
    const res = await query.limit(1).executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) === 1n;
  }

  async transferOwnerByIds({
    teamId,
    datasetIds,
    fromTmbId,
    toTmbId,
    tx
  }: {
    teamId: string;
    datasetIds: readonly string[];
    fromTmbId: string;
    toTmbId: string;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedFromId = this.tryNormalizeId(fromTmbId);
    if (normalizedTeamId === null || normalizedFromId === null) {
      return 0;
    }
    const validToId = this.normalizeId(EntityIdStringSchema.parse(toTmbId));
    const validIds = toUniqueEntityIds(datasetIds);
    if (validIds.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const res = await executor
        .updateTable(DatasetTableName)
        .set({ tmb_id: validToId })
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .where('tmb_id', '=', normalizedFromId)
        .executeTakeFirst();
      modified += Number(res.numChangedRows ?? 0n);
    }
    return modified;
  }

  async markDeleted({
    teamId,
    datasetIds,
    deleteTime,
    tx
  }: {
    teamId: string;
    datasetIds?: readonly string[];
    deleteTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }
    const deletedAt = deleteTime !== undefined ? PersistedDateSchema.parse(deleteTime) : new Date();

    if (datasetIds === undefined) {
      const res = await executor
        .updateTable(DatasetTableName)
        .set({ delete_time: deletedAt })
        .where('team_id', '=', normalizedTeamId)
        .executeTakeFirst();
      return Number(res.numChangedRows ?? 0n);
    }

    const validIds = toUniqueEntityIds(datasetIds);
    if (validIds.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const res = await executor
        .updateTable(DatasetTableName)
        .set({ delete_time: deletedAt })
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .executeTakeFirst();
      modified += Number(res.numChangedRows ?? 0n);
    }
    return modified;
  }

  async listDeletedIdsByIds({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(datasetIds);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetTableName)
        .select(['_id'])
        .where('_id', 'in', chunk)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is not', null)
        .execute();
      results.push(...this.parseList(rows, DatasetIdReadSchema).map((row) => row._id));
    }
    return results;
  }

  async deleteByIds({
    teamId,
    datasetIds,
    tx
  }: { teamId: string; datasetIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(datasetIds);
    if (normalizedTeamId === null || validIds.length === 0) {
      return 0;
    }

    return writeTx.run(async (activeExecutor) => {
      let deleted = 0;
      for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        await activeExecutor
          .deleteFrom(DatasetAncestorTableName)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', 'in', chunk)
          .execute();
        const res = await activeExecutor
          .deleteFrom(DatasetTableName)
          .where('team_id', '=', normalizedTeamId)
          .where('_id', 'in', chunk)
          .executeTakeFirst();
        deleted += Number(res.numDeletedRows ?? 0n);
      }
      return deleted;
    });
  }
}
