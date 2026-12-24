import { createHash } from 'node:crypto';
import {
  sql,
  type ExpressionBuilder,
  type Kysely,
  type RawBuilder,
  type SelectQueryBuilder,
  type SqlBool
} from 'kysely';
import {
  createEntityId,
  EntityIdSchema,
  EntityIdStringSchema,
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  DatasetCollectionTypeEnum,
  type TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetCollectionTrainingPausedStatusSchema,
  type ChunkSettingsSchema,
  DatasetRetrainSettingsSchema,
  type DatasetCollectionParsePayload,
  type DatasetCollectionTrainingPausedStatus
} from '@fastgpt/global/core/dataset/type';
import {
  DbRecordCorruptedError,
  DbTransactionConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import {
  chunkOceanBaseByParamBudget,
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  escapeOceanBaseLikePattern,
  OceanBaseRepositoryBase,
  parseOceanBaseIntegerColumn,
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
  clampQueryLimit,
  clampQueryOffset,
  isQueryOffsetOutOfRange,
  PersistedDateSchema,
  resolveEntityIdScope
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  CreateDatasetCollectionWriteSchema,
  DatasetCollectionApiImportRowReadSchema,
  DatasetCollectionApiSyncStateRowReadSchema,
  DatasetCollectionArchiveItemReadSchema,
  DatasetCollectionAuditDisplayReadSchema,
  DatasetCollectionBasicMetaReadSchema,
  DatasetCollectionCleanupTargetReadSchema,
  DatasetCollectionDatasetIdReadSchema,
  DatasetCollectionDeleteDetailReadSchema,
  DatasetCollectionIdDatasetReadSchema,
  DatasetCollectionIdParentReadSchema,
  DatasetCollectionIdReadSchema,
  DatasetCollectionIdTypeReadSchema,
  DatasetCollectionListItemReadSchema,
  DatasetCollectionMoveSourceStateReadSchema,
  DatasetCollectionNameReadSchema,
  DatasetCollectionParentLinkReadSchema,
  DatasetCollectionParseRawTextKeyReadSchema,
  DatasetCollectionParseTaskReadSchema,
  DatasetCollectionPathNodeReadSchema,
  DatasetCollectionPausedTrainingItemReadSchema,
  DatasetCollectionPermissionItemReadSchema,
  DatasetCollectionPermissionSourceReadSchema,
  DatasetCollectionPermissionSyncRowReadSchema,
  DatasetCollectionReadSchema,
  DatasetCollectionRecallSourceReadSchema,
  DatasetCollectionReconcileLockReadSchema,
  DatasetCollectionReconcileReadSchema,
  DatasetCollectionRetryLockReadSchema,
  DatasetCollectionRootPermissionNodeReadSchema,
  DatasetCollectionSyncChildrenFlagReadSchema,
  DatasetCollectionSyncDeleteSnapshotReadSchema,
  DatasetCollectionSyncPlanSnapshotReadSchema,
  DatasetCollectionTagCandidateReadSchema,
  DatasetCollectionTagSnapshotReadSchema,
  DatasetCollectionTrainingAdmissionReadSchema,
  DatasetCollectionTrainingPausedStatusWriteSchema,
  DatasetCollectionTrainingStatusReadSchema,
  DatasetCollectionTreeNodeReadSchema,
  DatasetTrainingPauseSchema,
  DatasetTrainingPauseStateSchema,
  DatasetTrainingPauseTeamRowSchema,
  DatasetTrainingPauseVersionSchema,
  type BulkRenameDatasetCollectionRepoItem,
  type BulkUpdateDatasetCollectionParentItem,
  type CreateDatasetCollectionWriteInput,
  type DatasetCollectionApiImportRowDTO,
  type DatasetCollectionApiSyncStateRowDTO,
  type DatasetCollectionArchiveItemDTO,
  type DatasetCollectionAuditDisplayDTO,
  type DatasetCollectionDTO,
  type DatasetCollectionIdDatasetDTO,
  type DatasetCollectionIdParentDTO,
  type DatasetCollectionIdTypeDTO,
  type DatasetCollectionListFilter,
  type DatasetCollectionListItemDTO,
  type DatasetCollectionListSortBy,
  type DatasetCollectionListSortOrder,
  type DatasetCollectionMoveSourceStateDTO,
  type DatasetCollectionParentLinkDTO,
  type DatasetCollectionParseRawTextKeyDTO,
  type DatasetCollectionParseTaskDTO,
  type DatasetCollectionPathNodeDTO,
  type DatasetCollectionPausedTrainingItemDTO,
  type DatasetCollectionPermissionItemDTO,
  type DatasetCollectionPermissionSourceDTO,
  type DatasetCollectionPermissionSyncRowDTO,
  type DatasetCollectionRebuildTrainingOp,
  type DatasetCollectionRecallSourceDTO,
  type DatasetCollectionReconcileDTO,
  type DatasetCollectionReconcileLockDTO,
  type DatasetCollectionRepository,
  type DatasetCollectionRetryLockDTO,
  type DatasetCollectionRootPermissionNodeDTO,
  type DatasetCollectionStoredTag,
  type DatasetCollectionSubtreeNodeView,
  type DatasetCollectionSubtreeNodeViewMap,
  type DatasetCollectionSyncChildrenFlagDTO,
  type DatasetCollectionSyncDeleteSnapshotDTO,
  type DatasetCollectionSyncPlanSnapshotDTO,
  type DatasetCollectionTagCandidateDTO,
  type DatasetCollectionTagLeafPrefilter,
  type DatasetCollectionTagPrefilterClause,
  type DatasetCollectionTagSnapshotDTO,
  type DatasetCollectionTrainingAdmissionDTO,
  type DatasetCollectionTrainingOrchestrationOperations,
  type DatasetCollectionTrainingPageDTO,
  type DatasetCollectionTrainingStatusDTO,
  type DatasetCollectionTreeNodeDTO,
  type DatasetTrainingPause,
  type DatasetTrainingPauseState,
  type LegacyApiFileFolderMigrationRepoItem,
  type UpdateDatasetCollectionMetadataInput
} from '../repo.type';
import {
  DatasetCollectionTableName,
  DatasetCollectionTagValueTableName,
  DatasetTrainingPauseTableName,
  type DatasetCollectionDatabase,
  type DatasetCollectionOceanBaseRow,
  type DatasetCollectionSelectableRow,
  type DatasetTrainingPauseOceanBaseRow
} from './table';

const DEFAULT_ARCHIVE_BATCH_SIZE = 500;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 10_000;
const DELETION_DATASET_BATCH_SIZE = 100;
const PENDING_DELETION_LIMIT = 100;
const ACTIVE_TRAINING_BATCH_SIZE = 500;
const PAUSE_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'status',
  'paused_at',
  'version',
  'gate_version'
] as const;
const PAUSE_TEAM_SCAN_BATCH_SIZE = 100;

type DatasetTrainingPauseSelectedRow = Pick<
  DatasetTrainingPauseOceanBaseRow,
  (typeof PAUSE_SELECT_COLUMNS)[number]
>;
// 单条 SQL 展开的相关 EXISTS 子查询硬上限，防止百级 AND 组合筛选在 SeekDB 触发 11049 查询内存超限。
const MAX_TAG_PREFILTER_SQL_EXISTS = 16;

const CHUNK_SETTING_FIELD_TO_COL = {
  trainingType: 'training_type',
  chunkTriggerType: 'chunk_trigger_type',
  chunkTriggerMinSize: 'chunk_trigger_min_size',
  dataEnhanceCollectionName: 'data_enhance_collection_name',
  imageIndex: 'image_index',
  autoIndexes: 'auto_indexes',
  indexPrefixTitle: 'index_prefix_title',
  chunkSettingMode: 'chunk_setting_mode',
  chunkSplitMode: 'chunk_split_mode',
  paragraphChunkAIMode: 'paragraph_chunk_ai_mode',
  paragraphChunkDeep: 'paragraph_chunk_deep',
  paragraphChunkMinSize: 'paragraph_chunk_min_size',
  chunkSize: 'chunk_size',
  chunkSplitter: 'chunk_splitter',
  indexSize: 'index_size',
  qaPrompt: 'qa_prompt'
} as const satisfies Record<keyof typeof ChunkSettingsSchema.shape, string>;

const BOOLEAN_CHUNK_SETTING_KEYS = new Set<string>([
  'dataEnhanceCollectionName',
  'imageIndex',
  'autoIndexes',
  'indexPrefixTitle'
]);

const FULL_SCALAR_COLUMNS = [
  '_id',
  'parent_id',
  'team_id',
  'tmb_id',
  'dataset_id',
  'type',
  'name',
  'tags_json',
  'create_time',
  'update_time',
  'file_id',
  'chunk_image_prefix_id',
  'raw_link',
  'api_file_id',
  'external_file_id',
  'external_file_url',
  'raw_text_length',
  'hash_raw_text',
  'parse_incomplete',
  'metadata_json',
  'forbid',
  'inherit_permission',
  'custom_pdf_parse',
  'api_file_parent_id',
  'sync_children',
  'training_type',
  'chunk_trigger_type',
  'chunk_trigger_min_size',
  'data_enhance_collection_name',
  'image_index',
  'auto_indexes',
  'index_prefix_title',
  'chunk_setting_mode',
  'chunk_split_mode',
  'paragraph_chunk_ai_mode',
  'paragraph_chunk_deep',
  'paragraph_chunk_min_size',
  'chunk_size',
  'chunk_splitter',
  'index_size',
  'qa_prompt'
] as const;

const TRAINING_COLUMNS = [
  'training_status',
  'training_paused_at',
  'training_revision',
  'training_run_id',
  'training_usage_id',
  'training_parse_status',
  'training_parse_run_id',
  'training_parse_clear_before_promote',
  'training_parse_next_promote_seq',
  'training_parse_raw_text_s3_key',
  'training_json'
] as const;

const FULL_SELECT_COLUMNS = [...FULL_SCALAR_COLUMNS, ...TRAINING_COLUMNS] as const;

const LIST_ITEM_COLUMNS = [
  '_id',
  'parent_id',
  'tmb_id',
  'name',
  'type',
  'forbid',
  'create_time',
  'update_time',
  'training_type',
  'training_status',
  'training_parse_status',
  'file_id',
  'raw_link',
  'tags_json',
  'external_file_id',
  'api_file_id',
  'sync_children'
] as const;

const CLEANUP_TARGET_COLUMNS = [
  '_id',
  'team_id',
  'dataset_id',
  'file_id',
  'metadata_json',
  'chunk_image_prefix_id',
  'training_parse_raw_text_s3_key'
] as const;

const DELETE_DETAIL_COLUMNS = [
  '_id',
  'team_id',
  'name',
  'type',
  'dataset_id',
  'file_id',
  'metadata_json',
  'parent_id',
  'api_file_id',
  'api_file_parent_id'
] as const;

const API_IMPORT_COLUMNS = [
  '_id',
  'api_file_id',
  'api_file_parent_id',
  'parent_id',
  'type',
  'inherit_permission',
  'metadata_json',
  'sync_children'
] as const;

const API_SYNC_STATE_COLUMNS = [
  '_id',
  'name',
  'api_file_id',
  'api_file_parent_id',
  'parent_id',
  'type',
  'sync_children',
  'metadata_json'
] as const;

const PERMISSION_SYNC_COLUMNS = [
  '_id',
  'api_file_id',
  'api_file_parent_id',
  'type',
  'parent_id',
  'inherit_permission',
  'metadata_json'
] as const;

const SYNC_PLAN_SNAPSHOT_COLUMNS = [
  '_id',
  'parent_id',
  'type',
  'name',
  'api_file_id',
  'api_file_parent_id',
  'inherit_permission',
  'sync_children',
  'metadata_json'
] as const;

const SYNC_DELETE_SNAPSHOT_COLUMNS = [
  '_id',
  'team_id',
  'dataset_id',
  'parent_id',
  'type',
  'api_file_id',
  'file_id',
  'metadata_json'
] as const;

const PendingDeletionSchema = DatasetCollectionCleanupTargetReadSchema.merge(
  DatasetCollectionIdTypeReadSchema
).refine(
  ({ chunkImagePrefixId }) => !chunkImagePrefixId || /^[a-f0-9]{24}$/.test(chunkImagePrefixId),
  {
    path: ['chunkImagePrefixId'],
    message: 'Invalid chunk image scope'
  }
);

const hashUtf8Sha256 = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex');

const encodeUtf8Buffer = (value: string): Buffer => Buffer.from(value, 'utf8');

const decodeUtf8Buffer = (value: Buffer | Uint8Array | string): string => {
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
  }
  return value;
};

const decodeSortKeyBuffer = (value: unknown): Buffer | null => {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  return null;
};

const PERMISSION_ITEM_COLUMNS = [
  '_id',
  'dataset_id',
  'tmb_id',
  'parent_id',
  'inherit_permission',
  'type'
] as const;

type CollectionSortKeyRow = {
  _id: string;
  _sortKey: Buffer | null;
  _cMs: number;
  _uMs: number;
};

const compareCollectionSortEntry = (
  a: CollectionSortKeyRow,
  b: CollectionSortKeyRow,
  sortBy: DatasetCollectionListSortBy,
  dir: 'asc' | 'desc'
): number => {
  const mult = dir === 'desc' ? -1 : 1;
  if (sortBy === 'name') {
    if (a._sortKey === null && b._sortKey === null) {
      return mult * compareOceanBaseUtf8(a._id, b._id);
    }
    if (a._sortKey === null) return -1 * mult;
    if (b._sortKey === null) return 1 * mult;
    // name_sort_key 已切换为 VARBINARY 精确字节序（无 PAD SPACE），与 Mongo 排序 1:1 等价。
    const cmp = Buffer.compare(a._sortKey, b._sortKey);
    return cmp !== 0 ? mult * cmp : mult * compareOceanBaseUtf8(a._id, b._id);
  }
  const aMs = sortBy === 'createTime' ? a._cMs : a._uMs;
  const bMs = sortBy === 'createTime' ? b._cMs : b._uMs;
  if (aMs !== bMs) {
    return aMs < bMs ? -1 * mult : 1 * mult;
  }
  return mult * compareOceanBaseUtf8(a._id, b._id);
};

type ListPartition =
  | { kind: 'ids'; ids: string[] }
  | { kind: 'parents'; ids: string[] }
  | { kind: 'all' };

type BudgetedListPartitionPlan = {
  partitions: ListPartition[];
  pushParentsInSql: boolean;
  pushTagsInSql: boolean;
  needsParentPostFilter: boolean;
  needsTagPostFilter: boolean;
  canExactCountInSql: boolean;
  tagFilters?: readonly { tagId: string; values: readonly (string | number)[] }[];
  parentIdSet: Set<string> | null;
};

const matchesTagFiltersOnRow = (
  rawTags: unknown,
  tagFilters: readonly { tagId: string; values: readonly (string | number)[] }[]
): boolean => {
  if (!Array.isArray(rawTags) || rawTags.length === 0) return false;
  return tagFilters.some((filterItem) => {
    const strSet = new Set(filterItem.values.filter((v): v is string => typeof v === 'string'));
    const numSet = new Set(
      filterItem.values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    );
    if (strSet.size === 0 && numSet.size === 0) return false;
    return rawTags.some((entry) => {
      if (
        !isPlainRecord(entry) ||
        entry.tagId !== filterItem.tagId ||
        !Object.hasOwn(entry, 'value')
      ) {
        return false;
      }
      const vals = Array.isArray(entry.value) ? entry.value : [entry.value];
      return vals.some(
        (v) =>
          (typeof v === 'string' && strSet.has(v)) ||
          (typeof v === 'number' && Number.isFinite(v) && numSet.has(v))
      );
    });
  });
};

const estimateTagFilterParams = (
  tagFilters: readonly { tagId: string; values: readonly (string | number)[] }[]
): number => tagFilters.reduce((sum, item) => sum + 4 + item.values.length * 2, 0);

const parseOptionalJson = (raw: unknown): unknown => {
  const parsed = parseOceanBaseJsonColumn(raw);
  return parsed === null || parsed === undefined ? undefined : parsed;
};

const toNullableTinyInt = (value: boolean | undefined): number | null =>
  value === undefined ? null : value ? 1 : 0;

/** 展开合法 24-hex tagId 的大小写精确候选项（与 Mongo `buildTagIdCandidates` 1:1 对齐）。 */
const buildTagIdCandidates = (tagId: string): string[] => {
  const normalized = normalizeEntityId(tagId);
  if (!isValidEntityId(normalized)) {
    return [normalized];
  }
  const upper = normalized.toUpperCase();
  return upper !== normalized ? [normalized, upper] : [normalized];
};

const buildTrainingObject = (row: {
  training_status: string | null;
  training_paused_at: Date | null;
  training_revision: number | string | null;
  training_run_id: string | null;
  training_usage_id: string | null;
  training_parse_status: string | null;
  training_parse_run_id: string | null;
  training_parse_clear_before_promote: number | null;
  training_parse_next_promote_seq: number | string | null;
  training_parse_raw_text_s3_key: string | null;
  training_json: unknown;
}): Record<string, unknown> | undefined => {
  if (row.training_status === null) {
    return undefined;
  }
  const rawJson = parseOptionalJson(row.training_json);
  const obj: Record<string, unknown> = isPlainRecord(rawJson) ? { ...rawJson } : {};

  obj.status = row.training_status;
  if (row.training_paused_at !== null) {
    obj.pausedAt = row.training_paused_at;
  } else {
    delete obj.pausedAt;
  }
  const parsedRevision = parseOceanBaseIntegerColumn(row.training_revision);
  if (parsedRevision !== null && parsedRevision !== undefined) {
    obj.revision = parsedRevision;
  }
  if (row.training_usage_id !== null) {
    obj.usageId = row.training_usage_id;
  }
  if (row.training_run_id !== null) {
    obj.runId = row.training_run_id;
  } else {
    delete obj.runId;
  }

  if (row.training_parse_status !== null) {
    const parseBase = isPlainRecord(obj.parse) ? { ...obj.parse } : {};
    parseBase.status = row.training_parse_status;
    if (row.training_parse_run_id !== null) {
      parseBase.parseRunId = row.training_parse_run_id;
    } else {
      delete parseBase.parseRunId;
    }
    if (row.training_parse_clear_before_promote !== null) {
      parseBase.clearBeforePromote = Boolean(row.training_parse_clear_before_promote);
    } else {
      delete parseBase.clearBeforePromote;
    }
    const parsedSeq = parseOceanBaseIntegerColumn(row.training_parse_next_promote_seq);
    if (parsedSeq !== null && parsedSeq !== undefined) {
      parseBase.nextPromoteSeq = parsedSeq;
    } else {
      delete parseBase.nextPromoteSeq;
    }
    if (row.training_parse_raw_text_s3_key !== null) {
      parseBase.rawTextS3Key = row.training_parse_raw_text_s3_key;
    } else {
      delete parseBase.rawTextS3Key;
    }
    obj.parse = parseBase;
  } else {
    delete obj.parse;
  }

  return obj;
};

type PlainTrainingColumnSet = {
  training_status: string | null;
  training_paused_at: Date | null;
  training_revision: number | null;
  training_run_id: string | null;
  training_usage_id: string | null;
  training_parse_status: string | null;
  training_parse_run_id: string | null;
  training_parse_clear_before_promote: number | null;
  training_parse_next_promote_seq: number | null;
  training_parse_raw_text_s3_key: string | null;
  training_json: Record<string, unknown> | null;
};

type TrainingColumnSet = {
  training_status: string | null;
  training_paused_at: Date | null;
  training_revision: number | null;
  training_run_id: RawBuilder<string> | null;
  training_usage_id: string | null;
  training_parse_status: string | null;
  training_parse_run_id: RawBuilder<string> | null;
  training_parse_clear_before_promote: number | null;
  training_parse_next_promote_seq: number | null;
  training_parse_raw_text_s3_key: RawBuilder<string> | null;
  training_json: RawBuilder<string> | null;
};

const extractPlainTrainingColumns = (
  training: Record<string, unknown> | undefined
): PlainTrainingColumnSet => {
  if (training === undefined) {
    return {
      training_status: null,
      training_paused_at: null,
      training_revision: null,
      training_run_id: null,
      training_usage_id: null,
      training_parse_status: null,
      training_parse_run_id: null,
      training_parse_clear_before_promote: null,
      training_parse_next_promote_seq: null,
      training_parse_raw_text_s3_key: null,
      training_json: null
    };
  }
  const parse = isPlainRecord(training.parse) ? training.parse : undefined;
  const pausedAtRaw = training.pausedAt;
  const pausedAt =
    pausedAtRaw instanceof Date
      ? pausedAtRaw
      : typeof pausedAtRaw === 'string'
        ? new Date(pausedAtRaw)
        : null;
  const jsonCopy: Record<string, unknown> = { ...training };
  if (jsonCopy.pausedAt instanceof Date) {
    jsonCopy.pausedAt = jsonCopy.pausedAt.toISOString();
  }
  return {
    training_status: typeof training.status === 'string' ? training.status : null,
    training_paused_at: pausedAt && !Number.isNaN(pausedAt.getTime()) ? pausedAt : null,
    training_revision: typeof training.revision === 'number' ? training.revision : null,
    training_run_id: typeof training.runId === 'string' ? training.runId : null,
    training_usage_id: typeof training.usageId === 'string' ? training.usageId : null,
    training_parse_status: parse && typeof parse.status === 'string' ? parse.status : null,
    training_parse_run_id: parse && typeof parse.parseRunId === 'string' ? parse.parseRunId : null,
    training_parse_clear_before_promote:
      parse && typeof parse.clearBeforePromote === 'boolean'
        ? parse.clearBeforePromote
          ? 1
          : 0
        : null,
    training_parse_next_promote_seq:
      parse && typeof parse.nextPromoteSeq === 'number' ? parse.nextPromoteSeq : null,
    training_parse_raw_text_s3_key:
      parse && typeof parse.rawTextS3Key === 'string' ? parse.rawTextS3Key : null,
    training_json: jsonCopy
  };
};

const serializeTrainingColumns = (
  training: Record<string, unknown> | undefined
): TrainingColumnSet => {
  const plain = extractPlainTrainingColumns(training);
  return {
    ...plain,
    training_run_id: sqlOceanBaseNullableUtf8Bin(plain.training_run_id),
    training_parse_run_id: sqlOceanBaseNullableUtf8Bin(plain.training_parse_run_id),
    training_parse_raw_text_s3_key: sqlOceanBaseNullableUtf8Bin(
      plain.training_parse_raw_text_s3_key
    ),
    training_json: plain.training_json !== null ? sqlOceanBaseJson(plain.training_json) : null
  };
};

const buildActiveParseObject = (parsePayload?: DatasetCollectionParsePayload) => ({
  status: 'active' as const,
  ...(parsePayload?.rawTextS3Key ? { rawTextS3Key: parsePayload.rawTextS3Key } : {}),
  ...(parsePayload?.pendingName !== undefined ? { pendingName: parsePayload.pendingName } : {}),
  ...(parsePayload?.clearBeforePromote ? { clearBeforePromote: true } : {}),
  ...(parsePayload?.retrainSettings
    ? { retrainSettings: DatasetRetrainSettingsSchema.parse(parsePayload.retrainSettings) }
    : {})
});

/** 将集合 `tags` 数组展开为 `dataset_collection_tag_values` ER 子表行（跳过无 `tagId` 的旧版纯字符串标签）。 */
const buildTagValueRows = ({
  teamId,
  datasetId,
  collectionId,
  tags
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  tags: readonly unknown[] | undefined;
}): Array<{
  _id: string;
  team_id: string;
  dataset_id: string;
  collection_id: string;
  entry_seq: number;
  tag_id: Buffer;
  value_type: string;
  str_value: RawBuilder<string> | null;
  num_value: number | null;
  raw_value_json: RawBuilder<string> | null;
}> => {
  if (!tags || tags.length === 0) {
    return [];
  }
  const rows: Array<{
    _id: string;
    team_id: string;
    dataset_id: string;
    collection_id: string;
    entry_seq: number;
    tag_id: Buffer;
    value_type: string;
    str_value: RawBuilder<string> | null;
    num_value: number | null;
    raw_value_json: RawBuilder<string> | null;
  }> = [];

  for (let entrySeq = 0; entrySeq < tags.length; entrySeq += 1) {
    const item = tags[entrySeq];
    if (!isPlainRecord(item)) {
      continue;
    }
    const rawTagId = item.tagId;
    const tagId = typeof rawTagId === 'string' ? rawTagId : '';
    if (!tagId || !Object.hasOwn(item, 'value') || item.value === undefined) {
      continue;
    }
    // tag_id 列为 VARBINARY(512)，统一按 UTF-8 Buffer 绑定以区分尾空格并免疫 NO_BACKSLASH_ESCAPES。
    const tagIdBytes = encodeUtf8Buffer(tagId);
    const val = item.value;
    if (Array.isArray(val)) {
      if (val.length === 0) {
        rows.push({
          _id: createEntityId(),
          team_id: teamId,
          dataset_id: datasetId,
          collection_id: collectionId,
          entry_seq: entrySeq,
          tag_id: tagIdBytes,
          value_type: 'empty_array',
          str_value: null,
          num_value: null,
          raw_value_json: null
        });
        continue;
      }
      for (const el of val) {
        if (typeof el === 'string') {
          rows.push({
            _id: createEntityId(),
            team_id: teamId,
            dataset_id: datasetId,
            collection_id: collectionId,
            entry_seq: entrySeq,
            tag_id: tagIdBytes,
            value_type: 'string',
            str_value: sqlOceanBaseUtf8Bin(el),
            num_value: null,
            raw_value_json: null
          });
        } else if (typeof el === 'number' && Number.isFinite(el)) {
          rows.push({
            _id: createEntityId(),
            team_id: teamId,
            dataset_id: datasetId,
            collection_id: collectionId,
            entry_seq: entrySeq,
            tag_id: tagIdBytes,
            value_type: 'number',
            str_value: null,
            num_value: el,
            raw_value_json: null
          });
        } else if (el !== undefined) {
          rows.push({
            _id: createEntityId(),
            team_id: teamId,
            dataset_id: datasetId,
            collection_id: collectionId,
            entry_seq: entrySeq,
            tag_id: tagIdBytes,
            value_type: 'other',
            str_value: null,
            num_value: null,
            raw_value_json: sqlOceanBaseJson(el)
          });
        }
      }
      continue;
    }
    if (typeof val === 'string') {
      rows.push({
        _id: createEntityId(),
        team_id: teamId,
        dataset_id: datasetId,
        collection_id: collectionId,
        entry_seq: entrySeq,
        tag_id: tagIdBytes,
        value_type: 'string',
        str_value: sqlOceanBaseUtf8Bin(val),
        num_value: null,
        raw_value_json: null
      });
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      rows.push({
        _id: createEntityId(),
        team_id: teamId,
        dataset_id: datasetId,
        collection_id: collectionId,
        entry_seq: entrySeq,
        tag_id: tagIdBytes,
        value_type: 'number',
        str_value: null,
        num_value: val,
        raw_value_json: null
      });
    } else {
      rows.push({
        _id: createEntityId(),
        team_id: teamId,
        dataset_id: datasetId,
        collection_id: collectionId,
        entry_seq: entrySeq,
        tag_id: tagIdBytes,
        value_type: 'other',
        str_value: null,
        num_value: null,
        raw_value_json: sqlOceanBaseJson(val)
      });
    }
  }
  return rows;
};

const buildTagLeafExistsSql = ({
  teamId,
  datasetId,
  leaf,
  maxArrayAllValues
}: {
  teamId: string;
  datasetId: string;
  leaf: DatasetCollectionTagLeafPrefilter;
  maxArrayAllValues?: number;
}) => {
  const dcIdRef = sql.ref(`${DatasetCollectionTableName}._id`);
  const tvTable = sql.table(DatasetCollectionTagValueTableName);

  if (leaf.kind === 'hasTag') {
    return sql<SqlBool>`EXISTS (
      SELECT 1 FROM ${tvTable} AS tv
      WHERE tv.team_id = ${teamId}
        AND tv.dataset_id = ${datasetId}
        AND tv.collection_id = ${dcIdRef}
        AND tv.tag_id = ${encodeUtf8Buffer(leaf.tagId)}
    )`;
  }

  if (leaf.kind === 'arrayAll') {
    const uniqueValues = Array.from(new Set(leaf.values));
    if (uniqueValues.length === 0) {
      return sql<SqlBool>`1 = 0`;
    }
    // 超出单条 SQL 参数预算时仅取前缀子集做无漏报预筛，完整集合交由调用方在内存中二次精确校验。
    const sqlValues =
      maxArrayAllValues !== undefined && uniqueValues.length > maxArrayAllValues
        ? uniqueValues.slice(0, maxArrayAllValues)
        : uniqueValues;
    const hashes = sqlValues.map(hashUtf8Sha256);
    return sql<SqlBool>`EXISTS (
      SELECT 1 FROM ${tvTable} AS tv
      WHERE tv.team_id = ${teamId}
        AND tv.dataset_id = ${datasetId}
        AND tv.collection_id = ${dcIdRef}
        AND tv.tag_id = ${encodeUtf8Buffer(leaf.tagId)}
        AND tv.value_type = 'string'
        AND tv.value_hash IN (${sql.join(hashes)})
        AND CAST(tv.str_value AS BINARY) IN (${sql.join(sqlValues.map(sqlOceanBaseBinary))})
      GROUP BY tv.entry_seq
      HAVING COUNT(DISTINCT CAST(tv.str_value AS BINARY)) = ${sqlValues.length}
    )`;
  }

  const opSql =
    leaf.op === 'eq'
      ? sql`=`
      : leaf.op === 'gt'
        ? sql`>`
        : leaf.op === 'gte'
          ? sql`>=`
          : leaf.op === 'lt'
            ? sql`<`
            : sql`<=`;
  return sql<SqlBool>`EXISTS (
    SELECT 1 FROM ${tvTable} AS tv
    WHERE tv.team_id = ${teamId}
      AND tv.dataset_id = ${datasetId}
      AND tv.collection_id = ${dcIdRef}
      AND tv.tag_id = ${encodeUtf8Buffer(leaf.tagId)}
      AND (
        (tv.value_type = 'number' AND tv.num_value ${opSql} ${leaf.value})
        OR tv.value_type = 'string'
      )
  )`;
};

const buildTagFilterItemExistsSql = ({
  teamId,
  datasetId,
  tagId,
  values
}: {
  teamId: string;
  datasetId: string;
  tagId: string;
  values: readonly (string | number)[];
}) => {
  const strValues = Array.from(new Set(values.filter((v): v is string => typeof v === 'string')));
  const numValues = Array.from(
    new Set(values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)))
  );
  if (strValues.length === 0 && numValues.length === 0) {
    return sql<SqlBool>`1 = 0`;
  }
  const branches = [];
  if (strValues.length > 0) {
    const hashes = strValues.map(hashUtf8Sha256);
    branches.push(
      sql<SqlBool>`(tv.value_type = 'string' AND tv.value_hash IN (${sql.join(hashes)}) AND CAST(tv.str_value AS BINARY) IN (${sql.join(strValues.map(sqlOceanBaseBinary))}))`
    );
  }
  if (numValues.length > 0) {
    branches.push(
      sql<SqlBool>`(tv.value_type = 'number' AND tv.num_value IN (${sql.join(numValues)}))`
    );
  }
  const dcIdRef = sql.ref(`${DatasetCollectionTableName}._id`);
  return sql<SqlBool>`EXISTS (
    SELECT 1 FROM ${sql.table(DatasetCollectionTagValueTableName)} AS tv
    WHERE tv.team_id = ${teamId}
      AND tv.dataset_id = ${datasetId}
      AND tv.collection_id = ${dcIdRef}
      AND tv.tag_id = ${encodeUtf8Buffer(tagId)}
      AND (${sql.join(branches, sql` OR `)})
  )`;
};

const mapChunkSettingsFromRow = (row: {
  training_type: string | null;
  chunk_trigger_type: string | null;
  chunk_trigger_min_size: number | null;
  data_enhance_collection_name: number | null;
  image_index: number | null;
  auto_indexes: number | null;
  index_prefix_title: number | null;
  chunk_setting_mode: string | null;
  chunk_split_mode: string | null;
  paragraph_chunk_ai_mode: string | null;
  paragraph_chunk_deep: number | null;
  paragraph_chunk_min_size: number | null;
  chunk_size: number | null;
  chunk_splitter: string | null;
  index_size: number | null;
  qa_prompt: string | null;
}) => ({
  trainingType: row.training_type,
  chunkTriggerType: row.chunk_trigger_type,
  chunkTriggerMinSize: row.chunk_trigger_min_size,
  dataEnhanceCollectionName: parseOceanBaseTinyIntBoolean(row.data_enhance_collection_name),
  imageIndex: parseOceanBaseTinyIntBoolean(row.image_index),
  autoIndexes: parseOceanBaseTinyIntBoolean(row.auto_indexes),
  indexPrefixTitle: parseOceanBaseTinyIntBoolean(row.index_prefix_title),
  chunkSettingMode: row.chunk_setting_mode,
  chunkSplitMode: row.chunk_split_mode,
  paragraphChunkAIMode: row.paragraph_chunk_ai_mode,
  paragraphChunkDeep: row.paragraph_chunk_deep,
  paragraphChunkMinSize: row.paragraph_chunk_min_size,
  chunkSize: row.chunk_size,
  chunkSplitter: row.chunk_splitter,
  indexSize: row.index_size,
  qaPrompt: row.qa_prompt
});

const buildParseCollectionUpdateSet = (
  update?: (
    | { name?: undefined; nameSortKey?: undefined }
    | { name: string; nameSortKey: string }
  ) & {
    rawTextLength?: number;
    hashRawText?: string;
    updateTime?: Date;
  }
): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  if (!update) return out;
  if (update.name !== undefined) {
    out.name = sqlOceanBaseUtf8Bin(update.name);
    out.name_sort_key = encodeUtf8Buffer(update.nameSortKey);
  }
  if (update.rawTextLength !== undefined) {
    out.raw_text_length = update.rawTextLength;
  }
  if (update.hashRawText !== undefined) {
    out.hash_raw_text = sqlOceanBaseUtf8Bin(update.hashRawText);
  }
  if (update.updateTime !== undefined) {
    out.update_time = PersistedDateSchema.parse(update.updateTime);
  }
  return out;
};

type ResolvedListFilter = {
  teamId: string;
  datasetId: string;
  selectFolder: boolean;
  parentMode:
    | { kind: 'any' }
    | { kind: 'root' }
    | { kind: 'parent'; parentId: string }
    | { kind: 'parents'; parentIds: string[] };
  nameContains?: string;
  tagFilters?: DatasetCollectionListFilter['tagFilters'];
  allowedCollectionIds?: string[];
};

/** `dataset_collections` 领域仓储的 OceanBase（4.3+ / SeekDB MySQL 兼容模式，`mysql2` + `Kysely`）策略实现。 */
export class OceanBaseDatasetCollectionRepository
  extends OceanBaseRepositoryBase<
    DatasetCollectionDatabase,
    typeof DatasetCollectionTableName,
    typeof DatasetCollectionReadSchema
  >
  implements DatasetCollectionRepository, DatasetCollectionTrainingOrchestrationOperations
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: DatasetCollectionTableName,
      readSchema: DatasetCollectionReadSchema,
      runtime
    });
  }

  private mapFullRow(
    row: Omit<
      DatasetCollectionOceanBaseRow,
      | 'api_file_id_hash'
      | 'external_file_id_hash'
      | 'api_file_source_id_hash'
      | 'delete_time'
      | 'name_sort_key'
      | 'tags_json'
      | 'metadata_json'
      | 'training_json'
    > & {
      tags_json: unknown;
      metadata_json: unknown;
      training_json: unknown;
    },
    options?: { excludeTraining?: boolean }
  ) {
    return {
      _id: row._id,
      parentId: row.parent_id,
      teamId: row.team_id,
      tmbId: row.tmb_id,
      datasetId: row.dataset_id,
      type: row.type,
      name: row.name,
      tags: parseOptionalJson(row.tags_json),
      createTime: row.create_time,
      updateTime: row.update_time,
      fileId: row.file_id,
      chunkImagePrefixId: row.chunk_image_prefix_id,
      rawLink: row.raw_link,
      apiFileId: row.api_file_id,
      externalFileId: row.external_file_id,
      externalFileUrl: row.external_file_url,
      rawTextLength: row.raw_text_length,
      hashRawText: row.hash_raw_text,
      parseIncomplete: parseOceanBaseTinyIntBoolean(row.parse_incomplete),
      metadata: parseOptionalJson(row.metadata_json),
      forbid: parseOceanBaseTinyIntBoolean(row.forbid),
      inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission),
      customPdfParse: parseOceanBaseTinyIntBoolean(row.custom_pdf_parse),
      apiFileParentId: row.api_file_parent_id,
      syncChildren: parseOceanBaseTinyIntBoolean(row.sync_children),
      ...(options?.excludeTraining ? {} : { training: buildTrainingObject(row) }),
      ...mapChunkSettingsFromRow(row)
    };
  }

  private mapCleanupTargetRow(row: {
    _id: string;
    team_id: string;
    dataset_id: string;
    file_id?: string | null;
    metadata_json: unknown;
    chunk_image_prefix_id?: string | null;
    training_parse_raw_text_s3_key?: string | null;
    type?: string;
  }) {
    return {
      _id: row._id,
      teamId: row.team_id,
      datasetId: row.dataset_id,
      ...(row.type !== undefined ? { type: row.type } : {}),
      fileId: row.file_id ?? undefined,
      metadata: parseOptionalJson(row.metadata_json),
      chunkImagePrefixId: row.chunk_image_prefix_id ?? undefined,
      ...(row.training_parse_raw_text_s3_key
        ? { training: { parse: { rawTextS3Key: row.training_parse_raw_text_s3_key } } }
        : {})
    };
  }

  private async replaceTagValuesForCollection({
    executor,
    tx,
    teamId,
    datasetId,
    collectionId,
    tags
  }: {
    executor: Kysely<DatasetCollectionDatabase>;
    tx: DbSession;
    teamId: string;
    datasetId: string;
    collectionId: string;
    tags: readonly unknown[];
  }): Promise<void> {
    await executor
      .deleteFrom(DatasetCollectionTagValueTableName)
      .where('collection_id', '=', collectionId)
      .execute();
    const rows = buildTagValueRows({ teamId, datasetId, collectionId, tags });
    if (rows.length > 0) {
      await this.insertChunked({
        table: DatasetCollectionTagValueTableName,
        rows,
        tx
      });
    }
  }

  private resolveListFilter(filter: DatasetCollectionListFilter): ResolvedListFilter | null {
    const teamId = this.tryNormalizeId(filter.teamId);
    const datasetId = this.tryNormalizeId(filter.datasetId);
    if (teamId === null || datasetId === null) {
      return null;
    }

    let parentMode: ResolvedListFilter['parentMode'] = { kind: 'any' };
    if (filter.parentScope !== undefined) {
      if (filter.parentScope.kind === 'root') {
        parentMode = { kind: 'root' };
      } else if (filter.parentScope.kind === 'parent') {
        const parentId = this.tryNormalizeId(filter.parentScope.parentId);
        if (parentId === null) return null;
        parentMode = { kind: 'parent', parentId };
      } else {
        const parentIds = toUniqueEntityIds(filter.parentScope.parentIds);
        if (parentIds.length === 0) return null;
        parentMode = { kind: 'parents', parentIds };
      }
    }

    let allowedCollectionIds: string[] | undefined;
    if (filter.allowedCollectionIds !== undefined) {
      const validIds = toUniqueEntityIds(filter.allowedCollectionIds);
      if (validIds.length === 0) return null;
      allowedCollectionIds = validIds;
    }

    return {
      teamId,
      datasetId,
      selectFolder: Boolean(filter.selectFolder),
      parentMode,
      ...(filter.nameContains ? { nameContains: filter.nameContains } : {}),
      ...(filter.tagFilters && filter.tagFilters.length > 0
        ? { tagFilters: filter.tagFilters }
        : {}),
      ...(allowedCollectionIds !== undefined ? { allowedCollectionIds } : {})
    };
  }

  private applyListScalarPredicates<TOutput>(
    base: SelectQueryBuilder<DatasetCollectionDatabase, 'dataset_collections', TOutput>,
    filter: ResolvedListFilter,
    options: {
      includeParentsInSql: boolean;
      includeTagsInSql: boolean;
      includeAllowedInSql: boolean;
    }
  ): SelectQueryBuilder<DatasetCollectionDatabase, 'dataset_collections', TOutput> {
    let query = base
      .where('team_id', '=', filter.teamId)
      .where('dataset_id', '=', filter.datasetId)
      .where('delete_time', 'is', null);

    if (filter.selectFolder) {
      query = query.where('type', '=', DatasetCollectionTypeEnum.folder);
    }

    if (filter.parentMode.kind === 'root') {
      query = query.where('parent_id', 'is', null);
    } else if (filter.parentMode.kind === 'parent') {
      query = query.where('parent_id', '=', filter.parentMode.parentId);
    } else if (options.includeParentsInSql && filter.parentMode.kind === 'parents') {
      query = query.where('parent_id', 'in', filter.parentMode.parentIds);
    }

    if (filter.nameContains) {
      const pattern = `%${escapeOceanBaseLikePattern(filter.nameContains.toLowerCase())}%`;
      query = query.where(sqlLikeWithEscape(sql`LOWER(${sql.ref('name')})`, pattern));
    }

    if (options.includeTagsInSql && filter.tagFilters && filter.tagFilters.length > 0) {
      const conditions = filter.tagFilters.map((item) =>
        buildTagFilterItemExistsSql({
          teamId: filter.teamId,
          datasetId: filter.datasetId,
          tagId: item.tagId,
          values: item.values
        })
      );
      query =
        conditions.length === 1
          ? query.where(conditions[0]!)
          : query.where((eb: ExpressionBuilder<DatasetCollectionDatabase, 'dataset_collections'>) =>
              eb.or(conditions)
            );
    }

    if (options.includeAllowedInSql && filter.allowedCollectionIds !== undefined) {
      query = query.where('_id', 'in', filter.allowedCollectionIds);
    }

    return query;
  }

  private applyListFilter<TOutput>(
    base: SelectQueryBuilder<DatasetCollectionDatabase, 'dataset_collections', TOutput>,
    filter: ResolvedListFilter
  ): SelectQueryBuilder<DatasetCollectionDatabase, 'dataset_collections', TOutput> {
    return this.applyListScalarPredicates(base, filter, {
      includeParentsInSql: true,
      includeTagsInSql: true,
      includeAllowedInSql: true
    });
  }

  private resolvePausedScope(params: {
    teamId: string;
    datasetId?: string;
    collectionId?: string;
    collectionIds?: readonly string[];
  }): {
    teamId: string;
    datasetId?: string;
    idScope?: string[];
  } | null {
    const teamId = this.tryNormalizeId(params.teamId);
    if (teamId === null) return null;
    const datasetId =
      params.datasetId !== undefined ? this.tryNormalizeId(params.datasetId) : undefined;
    if (datasetId === null) return null;
    const idScope = resolveEntityIdScope({
      singleId: params.collectionId,
      multiIds: params.collectionIds
    });
    if (idScope === null) return null;
    return {
      teamId,
      ...(datasetId !== undefined ? { datasetId } : {}),
      ...(idScope !== undefined ? { idScope } : {})
    };
  }

  private needsListParamBudgeting(filter: ResolvedListFilter): boolean {
    const tagParams = (filter.tagFilters ?? []).reduce(
      (sum, item) => sum + 4 + item.values.length * 2,
      0
    );
    const parentParams =
      filter.parentMode.kind === 'parents' ? filter.parentMode.parentIds.length : 0;
    const allowedParams = filter.allowedCollectionIds?.length ?? 0;
    return tagParams + parentParams + allowedParams > DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 64;
  }

  private planBudgetedListPartitions(filter: ResolvedListFilter): BudgetedListPartitionPlan {
    const totalBudget = DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 64;
    const baseFixedParams = 5;
    const tagFilters =
      filter.tagFilters && filter.tagFilters.length > 0 ? filter.tagFilters : undefined;
    const tagParams = tagFilters !== undefined ? estimateTagFilterParams(tagFilters) : 0;
    const parentIdSet =
      filter.parentMode.kind === 'parents' ? new Set(filter.parentMode.parentIds) : null;

    if (filter.allowedCollectionIds !== undefined) {
      const partitions: ListPartition[] = this.chunkBatch(
        filter.allowedCollectionIds,
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
      ).map((ids) => ({ kind: 'ids', ids }));
      const maxPartitionParams = Math.min(
        filter.allowedCollectionIds.length,
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
      );
      const remaining = totalBudget - baseFixedParams - maxPartitionParams;
      const pushParentsInSql =
        filter.parentMode.kind !== 'parents' ||
        (filter.parentMode.parentIds.length <= DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE &&
          filter.parentMode.parentIds.length <= remaining);
      const remainingAfterParents =
        remaining -
        (pushParentsInSql && filter.parentMode.kind === 'parents'
          ? filter.parentMode.parentIds.length
          : 0);
      const pushTagsInSql =
        tagFilters === undefined ||
        (tagFilters.length <= MAX_TAG_PREFILTER_SQL_EXISTS &&
          tagParams <= Math.min(500, remainingAfterParents));
      const needsParentPostFilter = filter.parentMode.kind === 'parents' && !pushParentsInSql;
      const needsTagPostFilter = tagFilters !== undefined && !pushTagsInSql;
      return {
        partitions,
        pushParentsInSql,
        pushTagsInSql,
        needsParentPostFilter,
        needsTagPostFilter,
        canExactCountInSql: !needsParentPostFilter && !needsTagPostFilter,
        tagFilters,
        parentIdSet
      };
    }

    if (filter.parentMode.kind === 'parents') {
      const partitions: ListPartition[] = this.chunkBatch(
        filter.parentMode.parentIds,
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
      ).map((ids) => ({ kind: 'parents', ids }));
      const maxPartitionParams = Math.min(
        filter.parentMode.parentIds.length,
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
      );
      const remaining = totalBudget - baseFixedParams - maxPartitionParams;
      const pushTagsInSql =
        tagFilters === undefined ||
        (tagFilters.length <= MAX_TAG_PREFILTER_SQL_EXISTS &&
          tagParams <= Math.min(500, remaining));
      const needsTagPostFilter = tagFilters !== undefined && !pushTagsInSql;
      return {
        partitions,
        pushParentsInSql: false,
        pushTagsInSql,
        needsParentPostFilter: false,
        needsTagPostFilter,
        canExactCountInSql: !needsTagPostFilter,
        tagFilters,
        parentIdSet
      };
    }

    // 仅 tagFilters 超预算：按 _id 游标有界分批扫主表并在窄列快照上内存复验，避免无界候选 Set 与宽行常驻。
    return {
      partitions: [{ kind: 'all' }],
      pushParentsInSql: true,
      pushTagsInSql: false,
      needsParentPostFilter: false,
      needsTagPostFilter: tagFilters !== undefined,
      canExactCountInSql: tagFilters === undefined,
      tagFilters,
      parentIdSet
    };
  }

  private applyListPartition<TOutput>(
    base: SelectQueryBuilder<DatasetCollectionDatabase, 'dataset_collections', TOutput>,
    filter: ResolvedListFilter,
    plan: BudgetedListPartitionPlan,
    partition: ListPartition
  ): SelectQueryBuilder<DatasetCollectionDatabase, 'dataset_collections', TOutput> {
    let query = this.applyListScalarPredicates(base, filter, {
      includeParentsInSql: plan.pushParentsInSql,
      includeTagsInSql: plan.pushTagsInSql,
      includeAllowedInSql: false
    });
    if (partition.kind === 'ids') {
      query = query.where('_id', 'in', partition.ids);
    } else if (partition.kind === 'parents') {
      query = query.where('parent_id', 'in', partition.ids);
    }
    return query;
  }

  private matchesListPlanSnapshot(
    plan: BudgetedListPartitionPlan,
    row: { parent_id?: string | null; tags_json?: unknown },
    options?: {
      recheckTags?: boolean;
      finalFetch?: boolean;
    }
  ): boolean {
    const checkParents =
      plan.needsParentPostFilter ||
      (options?.finalFetch === true && !plan.pushParentsInSql && plan.parentIdSet !== null);
    if (checkParents) {
      if (
        row.parent_id === null ||
        row.parent_id === undefined ||
        plan.parentIdSet === null ||
        !plan.parentIdSet.has(row.parent_id)
      ) {
        return false;
      }
    }
    if (
      (plan.needsTagPostFilter || options?.recheckTags === true) &&
      plan.tagFilters !== undefined
    ) {
      return matchesTagFiltersOnRow(parseOptionalJson(row.tags_json), plan.tagFilters);
    }
    return true;
  }

  /** 按互斥分片 + `_id` 游标（LIMIT 500）分批读取，保障每条 SQL 有界且内存不随总行数膨胀。 */
  private async forEachListPartitionCursorBatch<TRow extends { _id: string }>(
    filter: ResolvedListFilter,
    plan: BudgetedListPartitionPlan,
    buildSelect: () => SelectQueryBuilder<DatasetCollectionDatabase, 'dataset_collections', TRow>,
    onBatch: (rows: TRow[]) => void
  ): Promise<void> {
    for (const partition of plan.partitions) {
      if (partition.kind === 'ids') {
        // _id 为主键且每个分片 ≤ 500 条，单次带 LIMIT 500 查询即可覆盖整个分片。
        const rows = await this.applyListPartition(buildSelect(), filter, plan, partition)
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
        let query = this.applyListPartition(buildSelect(), filter, plan, partition)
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

  /* ============ 1. 基础读取与增删 ============ */

  async findById({
    id,
    teamId,
    datasetId,
    excludeTraining = false,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId?: string;
    datasetId?: string;
    excludeTraining?: boolean;
  } & DbReadOptions): Promise<DatasetCollectionDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const normalizedDatasetId =
      datasetId !== undefined ? this.tryNormalizeId(datasetId) : undefined;
    if (normalizedId === null || normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    let query = executor
      .selectFrom(DatasetCollectionTableName)
      .select(FULL_SELECT_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null);
    if (normalizedTeamId !== undefined) query = query.where('team_id', '=', normalizedTeamId);
    if (normalizedDatasetId !== undefined)
      query = query.where('dataset_id', '=', normalizedDatasetId);
    const row = await query.limit(1).executeTakeFirst();
    return row ? this.parseNullable(this.mapFullRow(row, { excludeTraining })) : null;
  }

  async findByIds({
    ids,
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    teamId?: string;
    datasetId?: string;
  } & DbReadOptions): Promise<DatasetCollectionDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const normalizedDatasetId =
      datasetId !== undefined ? this.tryNormalizeId(datasetId) : undefined;
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(DatasetCollectionTableName)
        .select(FULL_SELECT_COLUMNS)
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null);
      if (normalizedTeamId !== undefined) query = query.where('team_id', '=', normalizedTeamId);
      if (normalizedDatasetId !== undefined)
        query = query.where('dataset_id', '=', normalizedDatasetId);
      const rows = await query.execute();
      results.push(...this.parseList(rows.map((row) => this.mapFullRow(row))));
    }
    return results;
  }

  async findIdByExternalFileId({
    datasetId,
    externalFileId,
    tx,
    useReadReplica
  }: { datasetId: string; externalFileId: string } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedDatasetId === null || !externalFileId) {
      return null;
    }

    const hash = hashUtf8Sha256(externalFileId);
    const row = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id'])
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .where('external_file_id_hash', '=', hash)
      .where(
        sql<SqlBool>`CAST(${sql.ref('external_file_id')} AS BINARY) = ${sqlOceanBaseBinary(externalFileId)}`
      )
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(row, DatasetCollectionIdReadSchema)?._id ?? null;
  }

  async findIdByApiFileId({
    teamId,
    datasetId,
    apiFileId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    apiFileId: string;
  } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null || !apiFileId) {
      return null;
    }

    const hash = hashUtf8Sha256(apiFileId);
    const row = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .where('api_file_id_hash', '=', hash)
      .where(
        sql<SqlBool>`CAST(${sql.ref('api_file_id')} AS BINARY) = ${sqlOceanBaseBinary(apiFileId)}`
      )
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(row, DatasetCollectionIdReadSchema)?._id ?? null;
  }

  async existsById({ id, tx, useReadReplica }: { id: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    // 孤儿回收仅检查物理存在性（等价 includeDeleting: true），不附加 delete_time 过滤。
    const row = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id'])
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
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
      .selectFrom(DatasetCollectionTableName)
      .select(['name'])
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return (
      this.parseNullable(row ? { name: row.name } : null, DatasetCollectionNameReadSchema)?.name ??
      null
    );
  }

  async findDatasetIdById({
    teamId,
    collectionId,
    tx,
    useReadReplica
  }: { teamId: string; collectionId: string } & DbReadOptions): Promise<string | undefined> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedTeamId === null || normalizedColId === null) {
      return undefined;
    }

    const row = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['dataset_id'])
      .where('_id', '=', normalizedColId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(
      row ? { datasetId: row.dataset_id } : null,
      DatasetCollectionDatasetIdReadSchema
    )?.datasetId;
  }

  async findExistingIds({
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
        .selectFrom(DatasetCollectionTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .execute();
      results.push(...this.parseList(rows, DatasetCollectionIdReadSchema).map((r) => r._id));
    }
    return results;
  }

  async findPermissionSourcesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<DatasetCollectionPermissionSourceDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const validIds = toUniqueEntityIds(ids);
    if (validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionPermissionSourceDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select([
          '_id',
          'team_id',
          'dataset_id',
          'tmb_id',
          'parent_id',
          'type',
          'inherit_permission'
        ])
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row._id,
            teamId: row.team_id,
            datasetId: row.dataset_id,
            tmbId: row.tmb_id,
            parentId: row.parent_id,
            type: row.type,
            inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission)
          })),
          DatasetCollectionPermissionSourceReadSchema
        )
      );
    }
    return results;
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateDatasetCollectionWriteInput[] } & DbWriteOptions): Promise<
    DatasetCollectionDTO[]
  > {
    const writeTx = this.prepareWriteTx(tx);
    if (items.length === 0) {
      return [];
    }

    const now = new Date();
    const preparedRows = items.map((item) => {
      const parsed = CreateDatasetCollectionWriteSchema.parse(item);
      const id = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();
      const teamId = this.normalizeId(parsed.teamId);
      const tmbId = this.normalizeId(parsed.tmbId);
      const datasetId = this.normalizeId(parsed.datasetId);
      const parentId =
        parsed.parentId !== undefined && parsed.parentId !== null
          ? this.normalizeId(parsed.parentId)
          : null;
      const tags = parsed.tags !== undefined ? [...parsed.tags] : [];
      const metadata = parsed.metadata !== undefined ? parsed.metadata : {};
      const plainTraining = extractPlainTrainingColumns(
        parsed.training as Record<string, unknown> | undefined
      );
      const trainingCols = serializeTrainingColumns(
        parsed.training as Record<string, unknown> | undefined
      );

      // 先构建纯值行（零 RawBuilder），再从中派生字节/JSON 绑定写库参数，保证返回 DTO 与落库字节严格一致。
      const returnRow = {
        _id: id,
        parent_id: parentId,
        team_id: teamId,
        tmb_id: tmbId,
        dataset_id: datasetId,
        type: parsed.type,
        name: parsed.name,
        tags_json: tags,
        create_time: parsed.createTime ?? now,
        update_time: parsed.updateTime ?? now,
        file_id: parsed.fileId ?? null,
        chunk_image_prefix_id: parsed.chunkImagePrefixId ?? null,
        raw_link: parsed.rawLink ?? null,
        api_file_id: parsed.apiFileId ?? null,
        external_file_id: parsed.externalFileId ?? null,
        external_file_url: parsed.externalFileUrl ?? null,
        raw_text_length: parsed.rawTextLength ?? null,
        hash_raw_text: parsed.hashRawText ?? null,
        parse_incomplete: toNullableTinyInt(parsed.parseIncomplete),
        metadata_json: metadata,
        delete_time: null,
        forbid: toNullableTinyInt(parsed.forbid),
        inherit_permission:
          parsed.inheritPermission === undefined ? 1 : parsed.inheritPermission ? 1 : 0,
        custom_pdf_parse: toNullableTinyInt(parsed.customPdfParse),
        api_file_parent_id: parsed.apiFileParentId ?? null,
        sync_children: toNullableTinyInt(parsed.syncChildren),
        ...plainTraining,
        training_json: parsed.training ?? null,
        training_type: parsed.trainingType ?? null,
        chunk_trigger_type: parsed.chunkTriggerType ?? null,
        chunk_trigger_min_size: parsed.chunkTriggerMinSize ?? null,
        data_enhance_collection_name: toNullableTinyInt(parsed.dataEnhanceCollectionName),
        image_index: toNullableTinyInt(parsed.imageIndex),
        auto_indexes: toNullableTinyInt(parsed.autoIndexes),
        index_prefix_title: toNullableTinyInt(parsed.indexPrefixTitle),
        chunk_setting_mode: parsed.chunkSettingMode ?? null,
        chunk_split_mode: parsed.chunkSplitMode ?? null,
        paragraph_chunk_ai_mode: parsed.paragraphChunkAIMode ?? null,
        paragraph_chunk_deep: parsed.paragraphChunkDeep ?? null,
        paragraph_chunk_min_size: parsed.paragraphChunkMinSize ?? null,
        chunk_size: parsed.chunkSize ?? null,
        chunk_splitter: parsed.chunkSplitter ?? null,
        index_size: parsed.indexSize ?? null,
        qa_prompt: parsed.qaPrompt ?? null
      };

      const dbRow = {
        ...returnRow,
        name: sqlOceanBaseUtf8Bin(returnRow.name),
        name_sort_key: encodeUtf8Buffer(parsed.nameSortKey),
        tags_json: sqlOceanBaseJson(returnRow.tags_json),
        file_id: sqlOceanBaseNullableUtf8Bin(returnRow.file_id),
        chunk_image_prefix_id: sqlOceanBaseNullableUtf8Bin(returnRow.chunk_image_prefix_id),
        raw_link: sqlOceanBaseNullableUtf8Bin(returnRow.raw_link),
        api_file_id: sqlOceanBaseNullableUtf8Bin(returnRow.api_file_id),
        external_file_id: sqlOceanBaseNullableUtf8Bin(returnRow.external_file_id),
        external_file_url: sqlOceanBaseNullableUtf8Bin(returnRow.external_file_url),
        hash_raw_text: sqlOceanBaseNullableUtf8Bin(returnRow.hash_raw_text),
        metadata_json: sqlOceanBaseJson(returnRow.metadata_json),
        api_file_parent_id: sqlOceanBaseNullableUtf8Bin(returnRow.api_file_parent_id),
        ...trainingCols,
        training_type: sqlOceanBaseNullableUtf8Bin(returnRow.training_type),
        chunk_trigger_type: sqlOceanBaseNullableUtf8Bin(returnRow.chunk_trigger_type),
        chunk_setting_mode: sqlOceanBaseNullableUtf8Bin(returnRow.chunk_setting_mode),
        chunk_split_mode: sqlOceanBaseNullableUtf8Bin(returnRow.chunk_split_mode),
        paragraph_chunk_ai_mode: sqlOceanBaseNullableUtf8Bin(returnRow.paragraph_chunk_ai_mode),
        chunk_splitter: sqlOceanBaseNullableUtf8Bin(returnRow.chunk_splitter),
        qa_prompt: sqlOceanBaseNullableUtf8Bin(returnRow.qa_prompt)
      };

      const tagRows = buildTagValueRows({
        teamId,
        datasetId,
        collectionId: id,
        tags
      });
      return { dbRow, returnRow, tagRows };
    });

    const allTagRows = preparedRows.flatMap((entry) => entry.tagRows);

    return writeTx.run(async (_activeExecutor, activeTx) => {
      await this.insertChunked({
        rows: preparedRows.map((entry) => entry.dbRow),
        chunkSize: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
        tx: activeTx
      });
      if (allTagRows.length > 0) {
        await this.insertChunked({
          table: DatasetCollectionTagValueTableName,
          rows: allTagRows,
          chunkSize: DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
          tx: activeTx
        });
      }
      return preparedRows.map((entry) => this.parseRow(this.mapFullRow(entry.returnRow)));
    });
  }

  async touchForDataInsert({
    teamId,
    datasetId,
    collectionId,
    tx
  }: Parameters<DatasetCollectionRepository['touchForDataInsert']>[0]): Promise<boolean> {
    const executor = this.db(tx);
    const validColId = EntityIdStringSchema.parse(collectionId);
    const validTeamId = EntityIdStringSchema.parse(teamId);
    const validDatasetId = EntityIdStringSchema.parse(datasetId);
    const res = await executor
      .updateTable(DatasetCollectionTableName)
      .set({ update_time: sql`UTC_TIMESTAMP(3)` })
      .where('_id', '=', validColId)
      .where('team_id', '=', validTeamId)
      .where('dataset_id', '=', validDatasetId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) === 1n;
  }

  async *iterateActiveDeletionBatches({
    teamId,
    datasetId,
    tx
  }: Parameters<DatasetCollectionRepository['iterateActiveDeletionBatches']>[0]) {
    const executor = this.readDb({ tx, useReadReplica: false });
    const validTeamId = EntityIdStringSchema.parse(teamId);
    const validDatasetId = EntityIdStringSchema.parse(datasetId);
    let lastParentId: string | null | undefined;
    let lastSortKey: Buffer | null | undefined;
    let lastId: string | undefined;
    let hasCursor = false;

    while (true) {
      let query = executor
        .selectFrom(DatasetCollectionTableName)
        .select([
          '_id',
          'parent_id',
          'name_sort_key',
          'dataset_id',
          'file_id',
          'training_parse_raw_text_s3_key'
        ])
        .where('team_id', '=', validTeamId)
        .where('dataset_id', '=', validDatasetId)
        .where('delete_time', 'is', null)
        .orderBy('parent_id', 'asc')
        .orderBy('name_sort_key', 'asc')
        .orderBy('_id', 'asc')
        .limit(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE);

      if (hasCursor && lastId !== undefined) {
        const pExpr =
          lastParentId === null || lastParentId === undefined
            ? sql<SqlBool>`(parent_id IS NOT NULL OR (parent_id IS NULL AND (${
                lastSortKey === null || lastSortKey === undefined
                  ? sql`name_sort_key IS NOT NULL OR (name_sort_key IS NULL AND _id > ${lastId})`
                  : sql`name_sort_key > ${lastSortKey} OR (name_sort_key = ${lastSortKey} AND _id > ${lastId})`
              })))`
            : sql<SqlBool>`(parent_id > ${lastParentId} OR (parent_id = ${lastParentId} AND (${
                lastSortKey === null || lastSortKey === undefined
                  ? sql`name_sort_key IS NOT NULL OR (name_sort_key IS NULL AND _id > ${lastId})`
                  : sql`name_sort_key > ${lastSortKey} OR (name_sort_key = ${lastSortKey} AND _id > ${lastId})`
              })))`;
        query = query.where(pExpr);
      }

      const rows = await query.execute();
      if (rows.length === 0) break;

      const lastRaw = rows[rows.length - 1]!;
      lastParentId = lastRaw.parent_id;
      lastSortKey = decodeSortKeyBuffer(lastRaw.name_sort_key);
      lastId = lastRaw._id;
      hasCursor = true;

      const batch = rows.map((row) =>
        this.parseRow(
          {
            _id: row._id,
            datasetId: row.dataset_id,
            fileId: row.file_id ?? undefined,
            ...(row.training_parse_raw_text_s3_key
              ? { training: { parse: { rawTextS3Key: row.training_parse_raw_text_s3_key } } }
              : {})
          },
          DatasetCollectionParseRawTextKeyReadSchema
        )
      );
      yield batch;
      if (rows.length < DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) break;
    }
  }

  async markForDeletion({
    teamId,
    datasetId,
    collectionIds,
    tx
  }: Parameters<DatasetCollectionRepository['markForDeletion']>[0]): Promise<number> {
    const executor = this.db(tx);
    const validTeamId = EntityIdStringSchema.parse(teamId);
    const validDatasetId = EntityIdStringSchema.parse(datasetId);
    const validIds = toUniqueEntityIds(collectionIds);
    if (validIds.length === 0) {
      return 0;
    }

    const now = new Date();
    const clearedTraining = serializeTrainingColumns(undefined);
    let count = 0;
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const res = await executor
        .updateTable(DatasetCollectionTableName)
        .set({
          delete_time: now,
          forbid: 1,
          external_file_id: null,
          ...clearedTraining
        })
        .where('team_id', '=', validTeamId)
        .where('dataset_id', '=', validDatasetId)
        .where('delete_time', 'is', null)
        .where('_id', 'in', chunk)
        .executeTakeFirst();
      count += Number(res.numChangedRows ?? 0n);
    }
    return count;
  }

  async *iterateDeletionDatasets(): AsyncGenerator<{ _id: string; teamId: string }> {
    const executor = this.readDb({ useReadReplica: false });
    let cursor: string | undefined;
    while (true) {
      let query = executor
        .selectFrom(DatasetCollectionTableName)
        .select(['dataset_id as _id', sql<string>`MIN(team_id)`.as('team_id')])
        .where('delete_time', 'is not', null)
        .groupBy('dataset_id')
        .orderBy('dataset_id', 'asc')
        .limit(DELETION_DATASET_BATCH_SIZE);
      if (cursor !== undefined) {
        query = query.where('dataset_id', '>', cursor);
      }
      const rows = await query.execute();
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1]!._id;

      const parsed = this.parseList(
        rows.map((r) => ({ _id: r._id, teamId: r.team_id })),
        DatasetCollectionReadSchema.pick({ _id: true, teamId: true })
      );
      yield* parsed;
      if (rows.length < DELETION_DATASET_BATCH_SIZE) break;
    }
  }

  async listPendingDeletion({
    teamId,
    datasetId,
    excludedCollectionIds,
    tx
  }: Parameters<DatasetCollectionRepository['listPendingDeletion']>[0]) {
    const executor = this.readDb({ tx, useReadReplica: false });
    const validTeamId = EntityIdStringSchema.parse(teamId);
    const validDatasetId = EntityIdStringSchema.parse(datasetId);
    const excludedIds = toUniqueEntityIds(excludedCollectionIds);

    const mapPendingRow = (row: {
      _id: string;
      team_id: string;
      dataset_id: string;
      type: string;
      file_id: string | null;
      metadata_json: unknown;
      chunk_image_prefix_id: string | null;
      training_parse_raw_text_s3_key: string | null;
    }) => {
      try {
        return this.parseRow(this.mapCleanupTargetRow(row), PendingDeletionSchema);
      } catch (error) {
        if (!(error instanceof DbRecordCorruptedError)) throw error;
        return {
          invalidCollectionId: this.parseRow({ _id: row._id }, DatasetCollectionIdReadSchema)._id
        };
      }
    };

    if (excludedIds.length <= DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 16) {
      let query = executor
        .selectFrom(DatasetCollectionTableName)
        .select([...CLEANUP_TARGET_COLUMNS, 'type'])
        .where('team_id', '=', validTeamId)
        .where('dataset_id', '=', validDatasetId)
        .where('delete_time', 'is not', null)
        .limit(PENDING_DELETION_LIMIT);
      if (excludedIds.length > 0) {
        query = query.where('_id', 'not in', excludedIds);
      }
      const rows = await query.execute();
      return rows.map(mapPendingRow);
    }

    const excludedSet = new Set(excludedIds);
    const collected: ReturnType<typeof mapPendingRow>[] = [];
    let cursor: string | undefined;
    while (collected.length < PENDING_DELETION_LIMIT) {
      let query = executor
        .selectFrom(DatasetCollectionTableName)
        .select([...CLEANUP_TARGET_COLUMNS, 'type'])
        .where('team_id', '=', validTeamId)
        .where('dataset_id', '=', validDatasetId)
        .where('delete_time', 'is not', null)
        .orderBy('_id', 'asc')
        .limit(PENDING_DELETION_LIMIT);
      if (cursor !== undefined) {
        query = query.where('_id', '>', cursor);
      }
      const rows = await query.execute();
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1]!._id;
      for (const row of rows) {
        if (excludedSet.has(row._id)) continue;
        collected.push(mapPendingRow(row));
        if (collected.length >= PENDING_DELETION_LIMIT) break;
      }
      if (rows.length < PENDING_DELETION_LIMIT) break;
    }
    return collected;
  }

  async listDeletingIds({
    teamId,
    datasetId,
    tx
  }: Parameters<DatasetCollectionRepository['listDeletingIds']>[0]): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica: false });
    const validTeamId = EntityIdStringSchema.parse(teamId);
    const validDatasetId = EntityIdStringSchema.parse(datasetId);
    const rows = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id'])
      .where('team_id', '=', validTeamId)
      .where('dataset_id', '=', validDatasetId)
      .where('delete_time', 'is not', null)
      .execute();
    return rows.map((row) => this.parseRow(row, DatasetCollectionIdReadSchema)._id);
  }

  async deleteByIds({
    collectionIds,
    teamId,
    markedOnly,
    includeDeleting,
    tx
  }: Parameters<DatasetCollectionRepository['deleteByIds']>[0]): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const validIds = toUniqueEntityIds(collectionIds);
    if (normalizedTeamId === null || validIds.length === 0) {
      return 0;
    }

    return writeTx.run(async (activeExecutor) => {
      let deleted = 0;
      for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        let lockQuery = activeExecutor
          .selectFrom(DatasetCollectionTableName)
          .select(['_id'])
          .where('_id', 'in', chunk);
        if (normalizedTeamId !== undefined) {
          lockQuery = lockQuery.where('team_id', '=', normalizedTeamId);
        }
        if (markedOnly) {
          lockQuery = lockQuery.where('delete_time', 'is not', null);
        } else if (!includeDeleting) {
          lockQuery = lockQuery.where('delete_time', 'is', null);
        }
        const lockedRows = await lockQuery.forUpdate().execute();
        const targetIds = lockedRows.map((r) => r._id);
        if (targetIds.length === 0) continue;

        await activeExecutor
          .deleteFrom(DatasetCollectionTagValueTableName)
          .where('collection_id', 'in', targetIds)
          .execute();
        const res = await activeExecutor
          .deleteFrom(DatasetCollectionTableName)
          .where('_id', 'in', targetIds)
          .executeTakeFirst();
        deleted += Number(res.numDeletedRows ?? 0n);
      }
      return deleted;
    });
  }

  /* ============ 2. 目录树、路径、权限与所有权 ============ */

  async findParentLinkById({
    teamId,
    datasetId,
    id,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    id: string;
  } & DbReadOptions): Promise<DatasetCollectionParentLinkDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedTeamId === null || normalizedDatasetId === null || normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id', 'parent_id', 'type'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return row
      ? this.parseNullable(
          { _id: row._id, parentId: row.parent_id, type: row.type },
          DatasetCollectionParentLinkReadSchema
        )
      : null;
  }

  async listIdAndTypeByParents({
    teamId,
    datasetId,
    parentIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    parentIds: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionIdTypeDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validParentIds = toUniqueEntityIds(parentIds);
    if (normalizedTeamId === null || normalizedDatasetId === null || validParentIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionIdTypeDTO[] = [];
    for (const chunk of this.chunkBatch(validParentIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'type'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('parent_id', 'in', chunk)
        .execute();
      results.push(...this.parseList(rows, DatasetCollectionIdTypeReadSchema));
    }
    return results;
  }

  async listIdAndParentByIds({
    teamId,
    datasetId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionIdParentDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionIdParentDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'parent_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({ _id: r._id, parentId: r.parent_id })),
          DatasetCollectionIdParentReadSchema
        )
      );
    }
    return results;
  }

  async listFolderLinksByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<
    DatasetCollectionIdParentDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id', 'parent_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .where('type', '=', DatasetCollectionTypeEnum.folder)
      .execute();
    return this.parseList(
      rows.map((r) => ({ _id: r._id, parentId: r.parent_id })),
      DatasetCollectionIdParentReadSchema
    );
  }

  async findPathNodeById({
    teamId,
    datasetId,
    id,
    folderOnly = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    id: string;
    folderOnly?: boolean;
  } & DbReadOptions): Promise<DatasetCollectionPathNodeDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedTeamId === null || normalizedDatasetId === null || normalizedId === null) {
      return null;
    }

    let query = executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id', 'name', 'parent_id'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null);
    if (folderOnly) {
      query = query.where('type', '=', DatasetCollectionTypeEnum.folder);
    }
    const row = await query.limit(1).executeTakeFirst();
    return row
      ? this.parseNullable(
          { _id: row._id, name: row.name, parentId: row.parent_id },
          DatasetCollectionPathNodeReadSchema
        )
      : null;
  }

  async findSubtreeNodeById<TView extends DatasetCollectionSubtreeNodeView>({
    id,
    teamId,
    view,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId?: string;
    view: TView;
  } & DbReadOptions): Promise<DatasetCollectionSubtreeNodeViewMap[TView] | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const buildQuery = () => {
      let q = executor
        .selectFrom(DatasetCollectionTableName)
        .where('_id', '=', normalizedId)
        .where('delete_time', 'is', null);
      if (normalizedTeamId !== undefined) q = q.where('team_id', '=', normalizedTeamId);
      return q;
    };

    switch (view) {
      case 'idDataset': {
        const row = await buildQuery().select(['_id', 'dataset_id']).limit(1).executeTakeFirst();
        return (
          row
            ? this.parseNullable(
                { _id: row._id, datasetId: row.dataset_id },
                DatasetCollectionIdDatasetReadSchema
              )
            : null
        ) as DatasetCollectionSubtreeNodeViewMap[TView] | null;
      }
      case 'basicMeta': {
        const row = await buildQuery()
          .select(['_id', 'parent_id', 'name', 'metadata_json'])
          .limit(1)
          .executeTakeFirst();
        return (
          row
            ? this.parseNullable(
                {
                  _id: row._id,
                  parentId: row.parent_id,
                  name: row.name,
                  metadata: parseOptionalJson(row.metadata_json)
                },
                DatasetCollectionBasicMetaReadSchema
              )
            : null
        ) as DatasetCollectionSubtreeNodeViewMap[TView] | null;
      }
      case 'deleteDetail': {
        const row = await buildQuery().select(DELETE_DETAIL_COLUMNS).limit(1).executeTakeFirst();
        return (
          row
            ? this.parseNullable(
                {
                  _id: row._id,
                  teamId: row.team_id,
                  name: row.name,
                  type: row.type,
                  datasetId: row.dataset_id,
                  fileId: row.file_id,
                  metadata: parseOptionalJson(row.metadata_json),
                  parentId: row.parent_id,
                  apiFileId: row.api_file_id,
                  apiFileParentId: row.api_file_parent_id
                },
                DatasetCollectionDeleteDetailReadSchema
              )
            : null
        ) as DatasetCollectionSubtreeNodeViewMap[TView] | null;
      }
      case 'full': {
        const row = await buildQuery().select(FULL_SELECT_COLUMNS).limit(1).executeTakeFirst();
        return (row ? this.parseNullable(this.mapFullRow(row)) : null) as
          | DatasetCollectionSubtreeNodeViewMap[TView]
          | null;
      }
    }
  }

  async listSubtreeNodesByParent<TView extends DatasetCollectionSubtreeNodeView>({
    teamId,
    datasetId,
    parentId,
    view,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    parentId: string;
    view: TView;
  } & DbReadOptions): Promise<DatasetCollectionSubtreeNodeViewMap[TView][]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedParentId = this.tryNormalizeId(parentId);
    if (normalizedTeamId === null || normalizedDatasetId === null || normalizedParentId === null) {
      return [];
    }

    const baseQuery = executor
      .selectFrom(DatasetCollectionTableName)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('parent_id', '=', normalizedParentId)
      .where('delete_time', 'is', null);

    switch (view) {
      case 'idDataset': {
        const rows = await baseQuery.select(['_id', 'dataset_id']).execute();
        return this.parseList(
          rows.map((r) => ({ _id: r._id, datasetId: r.dataset_id })),
          DatasetCollectionIdDatasetReadSchema
        ) as DatasetCollectionSubtreeNodeViewMap[TView][];
      }
      case 'basicMeta': {
        const rows = await baseQuery
          .select(['_id', 'parent_id', 'name', 'metadata_json'])
          .execute();
        return this.parseList(
          rows.map((r) => ({
            _id: r._id,
            parentId: r.parent_id,
            name: r.name,
            metadata: parseOptionalJson(r.metadata_json)
          })),
          DatasetCollectionBasicMetaReadSchema
        ) as DatasetCollectionSubtreeNodeViewMap[TView][];
      }
      case 'deleteDetail': {
        const rows = await baseQuery.select(DELETE_DETAIL_COLUMNS).execute();
        return this.parseList(
          rows.map((r) => ({
            _id: r._id,
            teamId: r.team_id,
            name: r.name,
            type: r.type,
            datasetId: r.dataset_id,
            fileId: r.file_id,
            metadata: parseOptionalJson(r.metadata_json),
            parentId: r.parent_id,
            apiFileId: r.api_file_id,
            apiFileParentId: r.api_file_parent_id
          })),
          DatasetCollectionDeleteDetailReadSchema
        ) as DatasetCollectionSubtreeNodeViewMap[TView][];
      }
      case 'full': {
        const rows = await baseQuery.select(FULL_SELECT_COLUMNS).execute();
        return this.parseList(
          rows.map((r) => this.mapFullRow(r))
        ) as DatasetCollectionSubtreeNodeViewMap[TView][];
      }
    }
  }

  async findDirectChildren({
    teamId,
    datasetId,
    parentIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId?: string;
    parentIds: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionTreeNodeDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId =
      datasetId !== undefined ? this.tryNormalizeId(datasetId) : undefined;
    const validParentIds = toUniqueEntityIds(parentIds);
    if (normalizedTeamId === null || normalizedDatasetId === null || validParentIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionTreeNodeDTO[] = [];
    for (const chunk of this.chunkBatch(validParentIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'parent_id', 'inherit_permission'])
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .where('parent_id', 'in', chunk);
      if (normalizedDatasetId !== undefined)
        query = query.where('dataset_id', '=', normalizedDatasetId);
      const rows = await query.execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            parentId: r.parent_id,
            inheritPermission: parseOceanBaseTinyIntBoolean(r.inherit_permission)
          })),
          DatasetCollectionTreeNodeReadSchema
        )
      );
    }
    return results;
  }

  async listTreeNodesByIds({
    teamId,
    datasetId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionTreeNodeDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionTreeNodeDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'parent_id', 'inherit_permission'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            parentId: r.parent_id,
            inheritPermission: parseOceanBaseTinyIntBoolean(r.inherit_permission)
          })),
          DatasetCollectionTreeNodeReadSchema
        )
      );
    }
    return results;
  }

  async listMoveSourceStatesByIds({
    teamId,
    datasetId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionMoveSourceStateDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionMoveSourceStateDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'parent_id', 'type', 'inherit_permission'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            parentId: r.parent_id,
            type: r.type,
            inheritPermission: parseOceanBaseTinyIntBoolean(r.inherit_permission)
          })),
          DatasetCollectionMoveSourceStateReadSchema
        )
      );
    }
    return results;
  }

  async listRootInheritingForPermissionSync({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<
    DatasetCollectionRootPermissionNodeDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id', 'type', 'tmb_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .where('parent_id', 'is', null)
      .where(sql<SqlBool>`(inherit_permission IS NULL OR inherit_permission != 0)`)
      .execute();
    return this.parseList(
      rows.map((r) => ({ _id: r._id, type: r.type, tmbId: r.tmb_id })),
      DatasetCollectionRootPermissionNodeReadSchema
    );
  }

  async listPermissionItems({
    teamId,
    datasetId,
    datasetIds,
    excludeFolder = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId?: string;
    datasetIds?: readonly string[];
    excludeFolder?: boolean;
  } & DbReadOptions): Promise<{
    items: DatasetCollectionPermissionItemDTO[];
    skippedCount: number;
  }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return { items: [], skippedCount: 0 };
    }
    const scopedDatasetIds = resolveEntityIdScope({ singleId: datasetId, multiIds: datasetIds });
    if (scopedDatasetIds === null) {
      return { items: [], skippedCount: 0 };
    }

    const buildBase = () => {
      let q = executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'dataset_id', 'tmb_id', 'parent_id', 'inherit_permission', 'type'])
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null);
      if (excludeFolder) q = q.where('type', '!=', DatasetCollectionTypeEnum.folder);
      return q;
    };

    const mapRows = (
      rows: Array<{
        _id: string;
        dataset_id: string;
        tmb_id: string;
        parent_id: string | null;
        inherit_permission: number | null;
        type: string;
      }>
    ) =>
      this.parseList(
        rows.map((r) => ({
          _id: r._id,
          datasetId: r.dataset_id,
          tmbId: r.tmb_id,
          parentId: r.parent_id,
          inheritPermission: parseOceanBaseTinyIntBoolean(r.inherit_permission),
          type: r.type
        })),
        DatasetCollectionPermissionItemReadSchema
      );

    if (scopedDatasetIds !== undefined) {
      const items: DatasetCollectionPermissionItemDTO[] = [];
      let totalRaw = 0;
      for (const chunk of this.chunkBatch(scopedDatasetIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const rows = await buildBase().where('dataset_id', 'in', chunk).execute();
        totalRaw += rows.length;
        items.push(...mapRows(rows));
      }
      return { items, skippedCount: totalRaw - items.length };
    }

    const rows = await buildBase().execute();
    const items = mapRows(rows);
    return { items, skippedCount: rows.length - items.length };
  }

  async listPermissionItemsByIds({
    teamId,
    datasetId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionPermissionItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionPermissionItemDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'dataset_id', 'tmb_id', 'parent_id', 'inherit_permission', 'type'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            datasetId: r.dataset_id,
            tmbId: r.tmb_id,
            parentId: r.parent_id,
            inheritPermission: parseOceanBaseTinyIntBoolean(r.inherit_permission),
            type: r.type
          })),
          DatasetCollectionPermissionItemReadSchema
        )
      );
    }
    return results;
  }

  async setInheritPermission({
    id,
    teamId,
    inheritPermission,
    tx
  }: { id: string; teamId: string; inheritPermission: boolean } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return;
    }

    await executor
      .updateTable(DatasetCollectionTableName)
      .set({ inherit_permission: inheritPermission ? 1 : 0 })
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
  }

  async setParentAndInheritPermission({
    id,
    parentId,
    inheritPermission,
    tx
  }: {
    id: string;
    parentId: string | null;
    inheritPermission: boolean;
  } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedParentId = parentId !== null ? this.tryNormalizeId(parentId) : null;
    if (normalizedId === null || (parentId !== null && normalizedParentId === null)) {
      return;
    }

    await executor
      .updateTable(DatasetCollectionTableName)
      .set({
        parent_id: normalizedParentId,
        inherit_permission: inheritPermission ? 1 : 0
      })
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
  }

  async resetInheritPermissionByDataset({
    teamId,
    datasetId,
    ids,
    onlyInheriting = false,
    tx
  }: {
    teamId: string;
    datasetId: string;
    ids?: readonly string[];
    onlyInheriting?: boolean;
  } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return;
    }

    const applyUpdate = async (idChunk?: string[]) => {
      let query = executor
        .updateTable(DatasetCollectionTableName)
        .set({ inherit_permission: 1 })
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null);
      if (idChunk !== undefined) {
        query = query.where('_id', 'in', idChunk);
      }
      if (onlyInheriting) {
        query = query.where(sql<SqlBool>`(inherit_permission IS NULL OR inherit_permission != 0)`);
      }
      await query.executeTakeFirst();
    };

    if (ids !== undefined) {
      // 传入 ids（含空数组）时仅更新有效去重主键，避免空页或单页误重置整库集合。
      const validIds = toUniqueEntityIds(ids);
      if (validIds.length === 0) {
        return;
      }
      for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        await applyUpdate(chunk);
      }
      return;
    }

    await applyUpdate();
  }

  async markIndependent({
    teamId,
    datasetId,
    collectionIds,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
  } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(collectionIds);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      await executor
        .updateTable(DatasetCollectionTableName)
        .set({ inherit_permission: 0 })
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('_id', 'in', chunk)
        .executeTakeFirst();
    }
  }

  async countByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return 0;
    }

    const row = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(sql<string>`COUNT(*)`.as('cnt'))
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .executeTakeFirst();
    return Number(row?.cnt ?? 0);
  }

  async listIdsByDatasets({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validDatasetIds = toUniqueEntityIds(datasetIds);
    if (normalizedTeamId === null || validDatasetIds.length === 0) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(validDatasetIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .execute();
      results.push(...this.parseList(rows, DatasetCollectionIdReadSchema).map((r) => r._id));
    }
    return results;
  }

  async listIdAndDatasetByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<DatasetCollectionIdDatasetDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id', 'dataset_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .execute();
    return this.parseList(
      rows.map((r) => ({ _id: r._id, datasetId: r.dataset_id })),
      DatasetCollectionIdDatasetReadSchema
    );
  }

  async listIdAndDatasetByIds({
    teamId,
    collectionIds,
    tx,
    useReadReplica
  }: { teamId: string; collectionIds: readonly string[] } & DbReadOptions): Promise<
    DatasetCollectionIdDatasetDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(collectionIds);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionIdDatasetDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'dataset_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({ _id: r._id, datasetId: r.dataset_id })),
          DatasetCollectionIdDatasetReadSchema
        )
      );
    }
    return results;
  }

  async listOwnedIdAndDatasetPage({
    teamId,
    tmbId,
    afterId,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    afterId?: string;
    limit: number;
  } & DbReadOptions): Promise<{ items: DatasetCollectionIdDatasetDTO[]; nextCursor?: string }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    const normalizedAfterId = afterId !== undefined ? this.tryNormalizeId(afterId) : undefined;
    if (normalizedTeamId === null || normalizedTmbId === null || normalizedAfterId === null) {
      return { items: [] };
    }

    const safeLimit = clampQueryLimit(limit, { defaultLimit: 500, maxLimit: 5000 });
    let query = executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id', 'dataset_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .where('delete_time', 'is', null)
      .orderBy('_id', 'asc')
      .limit(safeLimit + 1);
    if (normalizedAfterId !== undefined) {
      query = query.where('_id', '>', normalizedAfterId);
    }
    const rows = await query.execute();
    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
    const nextCursor = hasMore ? pageRows[pageRows.length - 1]?._id : undefined;
    const items = this.parseList(
      pageRows.map((r) => ({ _id: r._id, datasetId: r.dataset_id })),
      DatasetCollectionIdDatasetReadSchema
    );
    return {
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {})
    };
  }

  async transferOwnerById({
    id,
    teamId,
    fromTmbId,
    toTmbId,
    tx
  }: {
    id: string;
    teamId?: string;
    fromTmbId?: string;
    toTmbId: string;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const normalizedFromId = fromTmbId !== undefined ? this.tryNormalizeId(fromTmbId) : undefined;
    const normalizedToId = this.tryNormalizeId(toTmbId);
    if (
      normalizedId === null ||
      normalizedTeamId === null ||
      normalizedFromId === null ||
      normalizedToId === null
    ) {
      return false;
    }

    let query = executor
      .updateTable(DatasetCollectionTableName)
      .set({ tmb_id: normalizedToId })
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null);
    if (normalizedTeamId !== undefined) query = query.where('team_id', '=', normalizedTeamId);
    if (normalizedFromId !== undefined) query = query.where('tmb_id', '=', normalizedFromId);
    const res = await query.limit(1).executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) === 1n;
  }

  async transferOwnerByIds({
    teamId,
    collectionIds,
    fromTmbId,
    toTmbId,
    tx
  }: {
    teamId: string;
    collectionIds: readonly string[];
    fromTmbId: string;
    toTmbId: string;
  } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedFromId = this.tryNormalizeId(fromTmbId);
    const normalizedToId = this.tryNormalizeId(toTmbId);
    const validIds = toUniqueEntityIds(collectionIds);
    if (
      normalizedTeamId === null ||
      normalizedFromId === null ||
      normalizedToId === null ||
      validIds.length === 0
    ) {
      return;
    }

    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      await executor
        .updateTable(DatasetCollectionTableName)
        .set({ tmb_id: normalizedToId })
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .where('tmb_id', '=', normalizedFromId)
        .where('delete_time', 'is', null)
        .executeTakeFirst();
    }
  }

  async transferOwnerByDatasets({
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
  } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedFromId = this.tryNormalizeId(fromTmbId);
    const normalizedToId = this.tryNormalizeId(toTmbId);
    const validDatasetIds = toUniqueEntityIds(datasetIds);
    if (
      normalizedTeamId === null ||
      normalizedFromId === null ||
      normalizedToId === null ||
      validDatasetIds.length === 0
    ) {
      return;
    }

    for (const chunk of this.chunkBatch(validDatasetIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      await executor
        .updateTable(DatasetCollectionTableName)
        .set({ tmb_id: normalizedToId })
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', 'in', chunk)
        .where('tmb_id', '=', normalizedFromId)
        .where('delete_time', 'is', null)
        .executeTakeFirst();
    }
  }

  /* ============ 3. 元数据更新、改名、层级与图片前缀 ============ */

  async updateMetadataById({
    id,
    name,
    nameSortKey,
    updateTime,
    tags,
    forbid,
    syncChildren,
    createTime,
    tx
  }: UpdateDatasetCollectionMetadataInput & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return;
    }

    const updateSet: Record<string, unknown> = {};
    if (name !== undefined) {
      updateSet.name = sqlOceanBaseUtf8Bin(name);
      updateSet.name_sort_key = encodeUtf8Buffer(nameSortKey);
    }
    if (updateTime !== undefined) {
      updateSet.update_time = PersistedDateSchema.parse(updateTime);
    }
    if (tags !== undefined) {
      updateSet.tags_json = sqlOceanBaseJson(tags);
    }
    if (forbid !== undefined) {
      updateSet.forbid = forbid ? 1 : 0;
    }
    if (syncChildren !== undefined) {
      updateSet.sync_children = syncChildren ? 1 : 0;
    }
    if (createTime !== undefined) {
      updateSet.create_time = PersistedDateSchema.parse(createTime);
    }

    if (Object.keys(updateSet).length === 0) {
      return;
    }

    if (tags === undefined) {
      await writeTx.executor
        .updateTable(DatasetCollectionTableName)
        .set(updateSet)
        .where('_id', '=', normalizedId)
        .where('delete_time', 'is', null)
        .limit(1)
        .executeTakeFirst();
      return;
    }

    await writeTx.run(async (activeExecutor, activeTx) => {
      const existing = await activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'team_id', 'dataset_id'])
        .where('_id', '=', normalizedId)
        .where('delete_time', 'is', null)
        .forUpdate()
        .limit(1)
        .executeTakeFirst();
      if (!existing) {
        return;
      }
      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set(updateSet)
        .where('_id', '=', normalizedId)
        .where('delete_time', 'is', null)
        .limit(1)
        .executeTakeFirst();
      await this.replaceTagValuesForCollection({
        executor: activeExecutor,
        tx: activeTx,
        teamId: existing.team_id,
        datasetId: existing.dataset_id,
        collectionId: normalizedId,
        tags
      });
    });
  }

  async bulkRename({
    teamId,
    datasetId,
    items,
    tx
  }: {
    teamId: string;
    datasetId: string;
    items: readonly BulkRenameDatasetCollectionRepoItem[];
  } & DbWriteOptions): Promise<{ modifiedCount: number }> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null || items.length === 0) {
      return { modifiedCount: 0 };
    }

    const validItems = items.flatMap((item) => {
      const colId = this.tryNormalizeId(item.collectionId);
      return colId !== null ? [{ ...item, colId }] : [];
    });
    if (validItems.length === 0) {
      return { modifiedCount: 0 };
    }

    return writeTx.run(async (activeExecutor) => {
      let modifiedCount = 0;
      for (const item of validItems) {
        let query = activeExecutor
          .updateTable(DatasetCollectionTableName)
          .set({
            name: sqlOceanBaseUtf8Bin(item.name),
            name_sort_key: encodeUtf8Buffer(item.nameSortKey)
          })
          .where('_id', '=', item.colId)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('delete_time', 'is', null);
        if (item.apiFileId !== undefined) {
          query = query
            .where('api_file_id_hash', '=', hashUtf8Sha256(item.apiFileId))
            .where(
              sql<SqlBool>`CAST(${sql.ref('api_file_id')} AS BINARY) = ${sqlOceanBaseBinary(item.apiFileId)}`
            );
        }
        const res = await query.limit(1).executeTakeFirst();
        modifiedCount += Number(res.numChangedRows ?? 0n);
      }
      return { modifiedCount };
    });
  }

  async bulkUpdateParents({
    teamId,
    updates,
    tx
  }: {
    teamId: string;
    updates: readonly BulkUpdateDatasetCollectionParentItem[];
  } & DbWriteOptions): Promise<{
    successIds: string[];
    failedIds: string[];
    matchedCount: number;
  }> {
    const writeTx = this.prepareWriteTx(tx);
    const failedIds: string[] = [];
    if (updates.length === 0) {
      return { successIds: [], failedIds, matchedCount: 0 };
    }
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return { successIds: [], failedIds: updates.map((item) => item.id), matchedCount: 0 };
    }

    const validEntries: Array<{
      id: string;
      colId: string;
      parentId: string | null;
      apiFileParentId: string | null;
    }> = [];
    for (const item of updates) {
      const colId = this.tryNormalizeId(item.id);
      const parentId = item.parentId !== null ? this.tryNormalizeId(item.parentId) : null;
      if (colId === null || (item.parentId !== null && parentId === null)) {
        failedIds.push(item.id);
        continue;
      }
      validEntries.push({
        id: item.id,
        colId,
        parentId,
        apiFileParentId: item.apiFileParentId ?? null
      });
    }
    if (validEntries.length === 0) {
      return { successIds: [], failedIds, matchedCount: 0 };
    }

    // 在可重试回调内创建并直接返回本次尝试的成功列表与计数，防止 1213 重放污染结果。
    const committed = await writeTx.run(async (activeExecutor) => {
      const attemptSuccessIds: string[] = [];
      let attemptMatchedCount = 0;
      for (const entry of validEntries) {
        const res = await activeExecutor
          .updateTable(DatasetCollectionTableName)
          .set({
            parent_id: entry.parentId,
            api_file_parent_id: sqlOceanBaseNullableUtf8Bin(entry.apiFileParentId)
          })
          .where('_id', '=', entry.colId)
          .where('team_id', '=', normalizedTeamId)
          .where('delete_time', 'is', null)
          .limit(1)
          .executeTakeFirst();
        attemptMatchedCount += Number(res.numUpdatedRows ?? 0n);
        attemptSuccessIds.push(entry.id);
      }
      return { successIds: attemptSuccessIds, matchedCount: attemptMatchedCount };
    });
    return { successIds: committed.successIds, failedIds, matchedCount: committed.matchedCount };
  }

  async setForbidByIds({
    teamId,
    datasetId,
    collectionIds,
    forbid,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
    forbid: boolean;
  } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(collectionIds);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      await executor
        .updateTable(DatasetCollectionTableName)
        .set({ forbid: forbid ? 1 : 0 })
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('_id', 'in', chunk)
        .executeTakeFirst();
    }
  }

  async setSyncChildrenByIds({
    teamId,
    datasetId,
    collectionIds,
    syncChildren,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
    syncChildren: boolean;
  } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(collectionIds);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      await executor
        .updateTable(DatasetCollectionTableName)
        .set({ sync_children: syncChildren ? 1 : 0 })
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('_id', 'in', chunk)
        .executeTakeFirst();
    }
  }

  async prepareRebuildCollections({
    teamId,
    datasetId,
    ids,
    disableImageIndex,
    tx
  }: Parameters<DatasetCollectionRepository['prepareRebuildCollections']>[0]): Promise<void> {
    const executor = this.db(tx);
    if (ids.length === 0) return;
    const normalizedTeamId = this.normalizeId(EntityIdStringSchema.parse(teamId));
    const normalizedDatasetId = this.normalizeId(EntityIdStringSchema.parse(datasetId));
    const normalizedIds = Array.from(
      new Set(ids.map((id) => this.normalizeId(EntityIdStringSchema.parse(id))))
    );

    for (const chunk of this.chunkBatch(normalizedIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      await executor
        .updateTable(DatasetCollectionTableName)
        .set({
          training_run_id: null,
          training_json: sql<string>`IF(training_json IS NULL OR JSON_TYPE(training_json) != 'OBJECT', training_json, JSON_REMOVE(training_json, '$.runId', '$.runningItems'))`,
          ...(disableImageIndex ? { image_index: 0 } : {})
        })
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('_id', 'in', chunk)
        .execute();
    }
  }

  async ensureChunkImagePrefixId({
    teamId,
    datasetId,
    collectionId,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
  } & DbWriteOptions): Promise<string | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedTeamId === null || normalizedDatasetId === null || normalizedColId === null) {
      return null;
    }

    return writeTx.run(async (activeExecutor) => {
      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set({ chunk_image_prefix_id: normalizedColId })
        .where('_id', '=', normalizedColId)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('chunk_image_prefix_id', 'is', null)
        .limit(1)
        .executeTakeFirst();

      const row = await activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(['chunk_image_prefix_id'])
        .where('_id', '=', normalizedColId)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .limit(1)
        .executeTakeFirst();
      return row?.chunk_image_prefix_id && row.chunk_image_prefix_id.length > 0
        ? row.chunk_image_prefix_id
        : null;
    });
  }

  async hasChunkImagePrefixId({
    teamId,
    datasetId,
    collectionId,
    chunkImagePrefixId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    chunkImagePrefixId: string;
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedColId === null ||
      !chunkImagePrefixId
    ) {
      return false;
    }

    const row = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id'])
      .where('_id', '=', normalizedColId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .where(
        sql<SqlBool>`CAST(${sql.ref('chunk_image_prefix_id')} AS BINARY) = ${sqlOceanBaseBinary(chunkImagePrefixId)}`
      )
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  async listParseRawTextKeysByIds({
    teamId,
    collectionIds,
    tx,
    useReadReplica
  }: { teamId: string; collectionIds: readonly string[] } & DbReadOptions): Promise<
    DatasetCollectionParseRawTextKeyDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(collectionIds);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionParseRawTextKeyDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'dataset_id', 'file_id', 'training_parse_raw_text_s3_key'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .where('training_parse_raw_text_s3_key', 'is not', null)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            datasetId: r.dataset_id,
            fileId: r.file_id ?? undefined,
            ...(r.training_parse_raw_text_s3_key
              ? { training: { parse: { rawTextS3Key: r.training_parse_raw_text_s3_key } } }
              : {})
          })),
          DatasetCollectionParseRawTextKeyReadSchema
        )
      );
    }
    return results;
  }

  async listDatasetDeletionBatch({
    teamId,
    datasetId,
    tx
  }: Parameters<DatasetCollectionRepository['listDatasetDeletionBatch']>[0]) {
    const executor = this.readDb({ tx, useReadReplica: false });
    const validTeamId = EntityIdStringSchema.parse(teamId);
    const validDatasetId = EntityIdStringSchema.parse(datasetId);
    // 整库删除包含已标记删除的集合（等价 includeDeleting: true），只投影清理必需字段。
    const rows = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id', 'team_id', 'dataset_id', 'metadata_json'])
      .where('team_id', '=', validTeamId)
      .where('dataset_id', '=', validDatasetId)
      .limit(100)
      .execute();
    return rows.map((row) => {
      const parsedMeta = parseOptionalJson(row.metadata_json);
      const relatedImgId =
        isPlainRecord(parsedMeta) && parsedMeta.relatedImgId !== undefined
          ? parsedMeta.relatedImgId
          : undefined;
      return this.parseRow(
        {
          _id: row._id,
          teamId: row.team_id,
          datasetId: row.dataset_id,
          ...(relatedImgId !== undefined ? { metadata: { relatedImgId } } : {})
        },
        DatasetCollectionCleanupTargetReadSchema
      );
    });
  }

  /* ============ 4. API 知识库同步 ============ */

  async listByDataset({
    teamId,
    datasetId,
    types,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    types?: readonly DatasetCollectionTypeEnum[];
  } & DbReadOptions): Promise<DatasetCollectionDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }
    if (types !== undefined && types.length === 0) {
      return [];
    }

    let query = executor
      .selectFrom(DatasetCollectionTableName)
      .select(FULL_SELECT_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null);
    if (types !== undefined) {
      query =
        types.length === 1
          ? query.where('type', '=', types[0]!)
          : query.where('type', 'in', [...types]);
    }
    const rows = await query.execute();
    return this.parseList(rows.map((row) => this.mapFullRow(row)));
  }

  async listSyncPlanSnapshotsByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
  } & DbReadOptions): Promise<DatasetCollectionSyncPlanSnapshotDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(SYNC_PLAN_SNAPSHOT_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .execute();
    return rows.map((row) =>
      this.parseRow(
        {
          _id: row._id,
          parentId: row.parent_id,
          type: row.type,
          name: row.name,
          apiFileId: row.api_file_id,
          apiFileParentId: row.api_file_parent_id,
          inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission),
          syncChildren: parseOceanBaseTinyIntBoolean(row.sync_children),
          metadata: parseOptionalJson(row.metadata_json)
        },
        DatasetCollectionSyncPlanSnapshotReadSchema
      )
    );
  }

  async listSyncDeleteSnapshotsByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
  } & DbReadOptions): Promise<DatasetCollectionSyncDeleteSnapshotDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(SYNC_DELETE_SNAPSHOT_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .execute();
    return rows.map((row) =>
      this.parseRow(
        {
          _id: row._id,
          teamId: row.team_id,
          datasetId: row.dataset_id,
          parentId: row.parent_id,
          type: row.type,
          apiFileId: row.api_file_id,
          fileId: row.file_id,
          metadata: parseOptionalJson(row.metadata_json)
        },
        DatasetCollectionSyncDeleteSnapshotReadSchema
      )
    );
  }

  async listApiFileIdsByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['api_file_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .where('api_file_id', 'is not', null)
      .execute();
    return rows
      .map((r) => r.api_file_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
  }

  async listApiCollectionsForImport({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<
    DatasetCollectionApiImportRowDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(API_IMPORT_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .execute();
    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        apiFileId: row.api_file_id,
        apiFileParentId: row.api_file_parent_id,
        parentId: row.parent_id,
        type: row.type,
        inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission),
        metadata: parseOptionalJson(row.metadata_json),
        syncChildren: parseOceanBaseTinyIntBoolean(row.sync_children)
      })),
      DatasetCollectionApiImportRowReadSchema
    );
  }

  async listApiCollectionsForSyncState({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<
    DatasetCollectionApiSyncStateRowDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(API_SYNC_STATE_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .where('api_file_id', 'is not', null)
      .execute();
    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        name: row.name,
        apiFileId: row.api_file_id,
        apiFileParentId: row.api_file_parent_id,
        parentId: row.parent_id,
        type: row.type,
        syncChildren: parseOceanBaseTinyIntBoolean(row.sync_children),
        metadata: parseOptionalJson(row.metadata_json)
      })),
      DatasetCollectionApiSyncStateRowReadSchema
    );
  }

  async listPermissionSyncTargets({
    teamId,
    datasetId,
    ids,
    parentIds,
    onlyWithApiFileId = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    ids?: readonly string[];
    parentIds?: readonly string[];
    onlyWithApiFileId?: boolean;
  } & DbReadOptions): Promise<DatasetCollectionPermissionSyncRowDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const validIds = ids !== undefined ? toUniqueEntityIds(ids) : undefined;
    const validParentIds = parentIds !== undefined ? toUniqueEntityIds(parentIds) : undefined;
    if (
      (validIds !== undefined && validIds.length === 0) ||
      (validParentIds !== undefined && validParentIds.length === 0)
    ) {
      return [];
    }

    const buildBase = () => {
      let q = executor
        .selectFrom(DatasetCollectionTableName)
        .select(PERMISSION_SYNC_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null);
      if (onlyWithApiFileId) q = q.where('api_file_id', 'is not', null);
      return q;
    };

    const mapRows = (
      rows: Array<{
        _id: string;
        api_file_id: string | null;
        api_file_parent_id: string | null;
        type: string;
        parent_id: string | null;
        inherit_permission: number | null;
        metadata_json: unknown;
      }>
    ) =>
      this.parseList(
        rows.map((row) => ({
          _id: row._id,
          apiFileId: row.api_file_id,
          apiFileParentId: row.api_file_parent_id,
          type: row.type,
          parentId: row.parent_id,
          inheritPermission: parseOceanBaseTinyIntBoolean(row.inherit_permission),
          metadata: parseOptionalJson(row.metadata_json)
        })),
        DatasetCollectionPermissionSyncRowReadSchema
      );

    if (validIds !== undefined && validParentIds !== undefined) {
      const results: DatasetCollectionPermissionSyncRowDTO[] = [];
      for (const parentChunk of this.chunkBatch(
        validParentIds,
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
      )) {
        for (const idChunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
          const rows = await buildBase()
            .where('parent_id', 'in', parentChunk)
            .where('_id', 'in', idChunk)
            .execute();
          results.push(...mapRows(rows));
        }
      }
      return results;
    }

    if (validIds !== undefined) {
      const results: DatasetCollectionPermissionSyncRowDTO[] = [];
      for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        results.push(...mapRows(await buildBase().where('_id', 'in', chunk).execute()));
      }
      return results;
    }

    if (validParentIds !== undefined) {
      const results: DatasetCollectionPermissionSyncRowDTO[] = [];
      for (const chunk of this.chunkBatch(validParentIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        results.push(...mapRows(await buildBase().where('parent_id', 'in', chunk).execute()));
      }
      return results;
    }

    return mapRows(await buildBase().execute());
  }

  async listSyncChildrenFlagsByIds({
    teamId,
    datasetId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionSyncChildrenFlagDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionSyncChildrenFlagDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'sync_children'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            syncChildren: parseOceanBaseTinyIntBoolean(r.sync_children)
          })),
          DatasetCollectionSyncChildrenFlagReadSchema
        )
      );
    }
    return results;
  }

  async findIdAndParentByApiFileIdOrSource({
    teamId,
    datasetId,
    apiFileIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    apiFileIds: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionIdParentDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const uniqueApiFileIds = Array.from(new Set(apiFileIds.filter(Boolean)));
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      uniqueApiFileIds.length === 0
    ) {
      return [];
    }

    const results: DatasetCollectionIdParentDTO[] = [];
    const seen = new Set<string>();
    for (const chunk of chunkOceanBaseByParamBudget({
      items: uniqueApiFileIds,
      estimateParams: () => 4,
      maxParams: DEFAULT_OCEANBASE_MAX_BIND_PARAMS
    })) {
      const hashes = chunk.map(hashUtf8Sha256);
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'parent_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where((eb) =>
          eb.or([
            eb.and([
              eb('api_file_id_hash', 'in', hashes),
              sql<SqlBool>`CAST(${sql.ref('api_file_id')} AS BINARY) IN (${sql.join(chunk.map(sqlOceanBaseBinary))})`
            ]),
            eb.and([
              eb('api_file_source_id_hash', 'in', hashes),
              sql<SqlBool>`CAST(JSON_UNQUOTE(JSON_EXTRACT(${sql.ref('metadata_json')}, '$.apiFileSourceId')) AS BINARY) IN (${sql.join(chunk.map(sqlOceanBaseBinary))})`
            ])
          ])
        )
        .execute();
      for (const parsed of this.parseList(
        rows.map((r) => ({ _id: r._id, parentId: r.parent_id })),
        DatasetCollectionIdParentReadSchema
      )) {
        if (!seen.has(parsed._id)) {
          seen.add(parsed._id);
          results.push(parsed);
        }
      }
    }
    return results;
  }

  async findExistingIdsByApiFileIds({
    teamId,
    datasetId,
    apiFileIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    apiFileIds: readonly string[];
  } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const uniqueApiFileIds = Array.from(new Set(apiFileIds.filter(Boolean)));
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      uniqueApiFileIds.length === 0
    ) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of chunkOceanBaseByParamBudget({
      items: uniqueApiFileIds,
      estimateParams: () => 2,
      maxParams: DEFAULT_OCEANBASE_MAX_BIND_PARAMS
    })) {
      const hashes = chunk.map(hashUtf8Sha256);
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('api_file_id_hash', 'in', hashes)
        .where(
          sql<SqlBool>`CAST(${sql.ref('api_file_id')} AS BINARY) IN (${sql.join(chunk.map(sqlOceanBaseBinary))})`
        )
        .execute();
      results.push(...this.parseList(rows, DatasetCollectionIdReadSchema).map((r) => r._id));
    }
    return results;
  }

  async applyLegacyApiFileFolderMigrations({
    teamId,
    datasetId,
    migrations,
    tx
  }: {
    teamId: string;
    datasetId: string;
    migrations: readonly LegacyApiFileFolderMigrationRepoItem[];
  } & DbWriteOptions): Promise<{ matchedCount: number }> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null || migrations.length === 0) {
      return { matchedCount: 0 };
    }

    const validItems = migrations.flatMap((item) => {
      const colId = this.tryNormalizeId(item.collectionId);
      const oldParentId = item.oldParentId !== null ? this.tryNormalizeId(item.oldParentId) : null;
      if (colId === null || (item.oldParentId !== null && oldParentId === null)) {
        return [];
      }
      return [{ ...item, colId, oldParentId }];
    });
    if (validItems.length === 0) {
      return { matchedCount: 0 };
    }

    // 在可重试回调内累加并直接返回本次尝试计数，防止 1213 重放重复计数。
    const matchedCount = await writeTx.run(async (activeExecutor) => {
      let attemptMatchedCount = 0;
      for (const item of validItems) {
        let lockQuery = activeExecutor
          .selectFrom(DatasetCollectionTableName)
          .select(['_id', 'metadata_json'])
          .where('_id', '=', item.colId)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('delete_time', 'is', null)
          .where('type', '=', DatasetCollectionTypeEnum.folder)
          .where('api_file_id_hash', '=', hashUtf8Sha256(item.sourceId))
          .where(
            sql<SqlBool>`CAST(${sql.ref('api_file_id')} AS BINARY) = ${sqlOceanBaseBinary(item.sourceId)}`
          )
          .where('api_file_source_id_hash', 'is', null)
          .where(
            sql<SqlBool>`JSON_EXTRACT(${sql.ref('metadata_json')}, '$.apiFileSourceId') IS NULL`
          );
        lockQuery =
          item.oldParentId === null
            ? lockQuery.where('parent_id', 'is', null)
            : lockQuery.where('parent_id', '=', item.oldParentId);
        lockQuery =
          item.inheritPermission === false
            ? lockQuery.where('inherit_permission', '=', 0)
            : lockQuery.where(
                sql<SqlBool>`(inherit_permission IS NULL OR inherit_permission != 0)`
              );
        const existing = await lockQuery.forUpdate().limit(1).executeTakeFirst();
        if (!existing) {
          continue;
        }

        const rawMeta = parseOptionalJson(existing.metadata_json);
        const nextMeta: Record<string, unknown> = isPlainRecord(rawMeta) ? { ...rawMeta } : {};
        nextMeta.apiFileSourceId = item.sourceId;
        nextMeta.apiFileLegacyDocument = true;

        await activeExecutor
          .updateTable(DatasetCollectionTableName)
          .set({
            api_file_id: sqlOceanBaseUtf8Bin(item.directoryId),
            metadata_json: sqlOceanBaseJson(nextMeta)
          })
          .where('_id', '=', item.colId)
          .limit(1)
          .executeTakeFirst();
        attemptMatchedCount += 1;
      }
      return attemptMatchedCount;
    });
    return { matchedCount };
  }

  async reEnableSyncFolders({
    teamId,
    datasetId,
    folderIds,
    tx
  }: {
    teamId: string;
    datasetId: string;
    folderIds: readonly string[];
  } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(folderIds);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      await executor
        .updateTable(DatasetCollectionTableName)
        .set({ sync_children: 1 })
        .where('_id', 'in', chunk)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('type', '=', DatasetCollectionTypeEnum.folder)
        .executeTakeFirst();
    }
  }

  async reEnableAllPausedApiFolders({
    teamId,
    datasetId,
    tx
  }: { teamId: string; datasetId: string } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return;
    }

    await executor
      .updateTable(DatasetCollectionTableName)
      .set({ sync_children: 1 })
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .where('type', '=', DatasetCollectionTypeEnum.folder)
      .where('api_file_id', 'is not', null)
      .where('sync_children', '=', 0)
      .executeTakeFirst();
  }

  /* ============ 5. 检索、列表、归档、审计与标签 ============ */

  async findNonFolderIdsByDatasetIds({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validDatasetIds = toUniqueEntityIds(datasetIds);
    if (normalizedTeamId === null || validDatasetIds.length === 0) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(validDatasetIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .where('type', '!=', DatasetCollectionTypeEnum.folder)
        .execute();
      results.push(...this.parseList(rows, DatasetCollectionIdReadSchema).map((r) => r._id));
    }
    return results;
  }

  async countNonFolderByDatasetIds({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<
    Map<string, number>
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const counts = new Map<string, number>();
    for (const id of datasetIds) {
      counts.set(id, 0);
    }

    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validRawIds = datasetIds.filter((id) => isValidEntityId(id));
    if (normalizedTeamId === null || validRawIds.length === 0) {
      return counts;
    }

    const rawKeysByCanonical = new Map<string, string[]>();
    for (const rawId of validRawIds) {
      const canonical = normalizeEntityId(rawId);
      const list = rawKeysByCanonical.get(canonical) ?? [];
      list.push(rawId);
      rawKeysByCanonical.set(canonical, list);
    }
    const uniqueIds = Array.from(rawKeysByCanonical.keys());

    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['dataset_id', sql<string>`COUNT(*)`.as('cnt')])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .where('type', '!=', DatasetCollectionTypeEnum.folder)
        .groupBy('dataset_id')
        .execute();
      for (const row of rows) {
        const canonical = normalizeEntityId(row.dataset_id);
        const count = Number(row.cnt ?? 0);
        const rawKeys = rawKeysByCanonical.get(canonical);
        if (rawKeys !== undefined) {
          for (const key of rawKeys) {
            counts.set(key, count);
          }
        } else {
          counts.set(canonical, count);
        }
      }
    }
    return counts;
  }

  async findRecallSourcesByIds({
    ids,
    tx,
    useReadReplica = true
  }: { ids: readonly string[] } & DbReadOptions): Promise<DatasetCollectionRecallSourceDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const validIds = toUniqueEntityIds(ids);
    if (validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionRecallSourceDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select([
          '_id',
          'name',
          'file_id',
          'raw_link',
          'api_file_id',
          'external_file_id',
          'external_file_url'
        ])
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            name: r.name,
            fileId: r.file_id,
            rawLink: r.raw_link,
            apiFileId: r.api_file_id,
            externalFileId: r.external_file_id,
            externalFileUrl: r.external_file_url
          })),
          DatasetCollectionRecallSourceReadSchema
        )
      );
    }
    return results;
  }

  async listForbidIdsByDatasets({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validDatasetIds = toUniqueEntityIds(datasetIds);
    if (normalizedTeamId === null || validDatasetIds.length === 0) {
      return [];
    }

    // 检索排除列表包含标记后尚未清空的集合（等价 includeDeleting: true）。
    const results: string[] = [];
    for (const chunk of this.chunkBatch(validDatasetIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', 'in', chunk)
        .where('forbid', '=', 1)
        .execute();
      results.push(...this.parseList(rows, DatasetCollectionIdReadSchema).map((r) => r._id));
    }
    return results;
  }

  async listIdsAndTypesByDatasetsAndIds({
    teamId,
    datasetIds,
    ids,
    tx,
    useReadReplica = true
  }: {
    teamId: string;
    datasetIds: readonly string[];
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionIdTypeDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validDatasetIds = toUniqueEntityIds(datasetIds);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || validDatasetIds.length === 0 || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionIdTypeDTO[] = [];
    for (const datasetChunk of this.chunkBatch(
      validDatasetIds,
      DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
    )) {
      for (const idChunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const rows = await executor
          .selectFrom(DatasetCollectionTableName)
          .select(['_id', 'type'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', 'in', datasetChunk)
          .where('_id', 'in', idChunk)
          .where('delete_time', 'is', null)
          .execute();
        results.push(...this.parseList(rows, DatasetCollectionIdTypeReadSchema));
      }
    }
    return results;
  }

  async listIdsByDatasetsAndParents({
    teamId,
    datasetIds,
    parentIds,
    tx,
    useReadReplica = true
  }: {
    teamId: string;
    datasetIds: readonly string[];
    parentIds: readonly string[];
  } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validDatasetIds = toUniqueEntityIds(datasetIds);
    const validParentIds = toUniqueEntityIds(parentIds);
    if (normalizedTeamId === null || validDatasetIds.length === 0 || validParentIds.length === 0) {
      return [];
    }

    const results: string[] = [];
    for (const datasetChunk of this.chunkBatch(
      validDatasetIds,
      DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
    )) {
      for (const parentChunk of this.chunkBatch(
        validParentIds,
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
      )) {
        const rows = await executor
          .selectFrom(DatasetCollectionTableName)
          .select(['_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', 'in', datasetChunk)
          .where('parent_id', 'in', parentChunk)
          .where('delete_time', 'is', null)
          .execute();
        results.push(...this.parseList(rows, DatasetCollectionIdReadSchema).map((r) => r._id));
      }
    }
    return results;
  }

  async listIdsByDatasetsAndCreateTime({
    teamId,
    datasetIds,
    createTimeGte,
    createTimeLte,
    tx,
    useReadReplica = true
  }: {
    teamId: string;
    datasetIds: readonly string[];
    createTimeGte?: Date;
    createTimeLte?: Date;
  } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validDatasetIds = toUniqueEntityIds(datasetIds);
    if (
      normalizedTeamId === null ||
      validDatasetIds.length === 0 ||
      (createTimeGte === undefined && createTimeLte === undefined)
    ) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(validDatasetIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', 'in', chunk)
        .where('delete_time', 'is', null);
      if (createTimeGte !== undefined) query = query.where('create_time', '>=', createTimeGte);
      if (createTimeLte !== undefined) query = query.where('create_time', '<=', createTimeLte);
      const rows = await query.execute();
      results.push(...this.parseList(rows, DatasetCollectionIdReadSchema).map((r) => r._id));
    }
    return results;
  }

  async listTagPrefilterCandidates({
    teamId,
    datasetId,
    requiredAllTagIds,
    anyTagIds,
    andValueFilters,
    tx,
    useReadReplica = true
  }: {
    teamId: string;
    datasetId: string;
    requiredAllTagIds?: readonly string[];
    anyTagIds?: readonly string[];
    andValueFilters?: readonly DatasetCollectionTagPrefilterClause[];
  } & DbReadOptions): Promise<DatasetCollectionTagCandidateDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const totalBudget = DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 64;
    const uniqueRequiredTagIds =
      requiredAllTagIds !== undefined && requiredAllTagIds.length > 0
        ? Array.from(new Set(requiredAllTagIds))
        : [];
    const uniqueAnyTagIds =
      uniqueRequiredTagIds.length === 0 && anyTagIds !== undefined && anyTagIds.length > 0
        ? Array.from(new Set(anyTagIds))
        : [];

    // 提前短路必然不可满足的空 arrayAll 顶层条件或全空 arrayAll orGroup。
    if (andValueFilters !== undefined) {
      for (const clause of andValueFilters) {
        if (clause.kind === 'arrayAll' && new Set(clause.values).size === 0) {
          return [];
        }
        if (
          clause.kind === 'orGroup' &&
          clause.branches.length > 0 &&
          clause.branches.every(
            (leaf) => leaf.kind === 'arrayAll' && new Set(leaf.values).size === 0
          )
        ) {
          return [];
        }
      }
    }

    const hasValueFilters = andValueFilters !== undefined && andValueFilters.length > 0;
    // 合并顶层 requiredAllTagIds 与所有非 orGroup AND 叶子隐含的必选 tagId（100% 无损），
    // 用单条 GROUP BY HAVING 承担核心预筛，仅占 1 个 EXISTS。
    const mergedRequiredTagIds: string[] = [];
    const mergedRequiredTagSet = new Set<string>();
    const addMergedRequiredTag = (tagId: string) => {
      if (!mergedRequiredTagSet.has(tagId)) {
        mergedRequiredTagSet.add(tagId);
        mergedRequiredTagIds.push(tagId);
      }
    };
    for (const tagId of uniqueRequiredTagIds) {
      addMergedRequiredTag(tagId);
    }
    if (andValueFilters !== undefined) {
      for (const clause of andValueFilters) {
        if (clause.kind !== 'orGroup') {
          addMergedRequiredTag(clause.tagId);
        }
      }
    }

    const reserveForAnyTag = uniqueAnyTagIds.length > 0;
    const maxRequiredSql =
      mergedRequiredTagIds.length > 0
        ? Math.min(
            mergedRequiredTagIds.length,
            reserveForAnyTag
              ? Math.max(1, Math.floor((totalBudget - 8) / 2))
              : hasValueFilters
                ? 800
                : totalBudget - 5
          )
        : 0;
    const pushedRequiredTagIds = mergedRequiredTagIds.slice(0, maxRequiredSql);
    const pushedRequiredTagSet = new Set(pushedRequiredTagIds);
    const postFilterRequiredTagIds = uniqueRequiredTagIds.filter(
      (tagId) => !pushedRequiredTagSet.has(tagId)
    );

    // 若必选标签集合已覆盖 anyTagIds 中任意一项，则无需再发射多余的 anyTag EXISTS。
    const effectiveAnyTagIds =
      uniqueAnyTagIds.length > 0 &&
      !uniqueAnyTagIds.some((tagId) => pushedRequiredTagSet.has(tagId))
        ? uniqueAnyTagIds
        : [];

    // 按完整 EXISTS 固定成本 + 绑定值精确记账，保证每条 SQL 参数数严格 ≤ totalBudget（< 1,500）且 EXISTS ≤ MAX_TAG_PREFILTER_SQL_EXISTS。
    const requiredParamsCost =
      pushedRequiredTagIds.length === 0
        ? 0
        : pushedRequiredTagIds.length === 1
          ? 3
          : 3 + pushedRequiredTagIds.length;
    const anyTagChunkBudget = hasValueFilters
      ? Math.min(800, Math.max(1, totalBudget - 2 - requiredParamsCost - 2))
      : Math.max(1, totalBudget - 4);
    const anyTagChunks: Array<string[] | undefined> =
      effectiveAnyTagIds.length > 0
        ? chunkOceanBaseByParamBudget({
            items: effectiveAnyTagIds,
            estimateParams: () => 1,
            maxParams: anyTagChunkBudget
          })
        : [undefined];
    const maxTagChunkLen =
      effectiveAnyTagIds.length > 0
        ? Math.max(...anyTagChunks.map((chunk) => chunk?.length ?? 0))
        : 0;

    let usedParams = 2 + requiredParamsCost + (maxTagChunkLen > 0 ? 2 + maxTagChunkLen : 0);
    let usedExists = (pushedRequiredTagIds.length > 0 ? 1 : 0) + (maxTagChunkLen > 0 ? 1 : 0);

    type PlannedSqlClause =
      | { kind: 'leaf'; leaf: DatasetCollectionTagLeafPrefilter; maxArrayAllValues?: number }
      | {
          kind: 'orGroup';
          branches: DatasetCollectionTagLeafPrefilter[];
          maxArrayAllValues?: number;
        }
      | { kind: 'tagIdsPrefilter'; tagIds: string[] };

    const plannedSqlClauses: PlannedSqlClause[] = [];
    const clausesNeedingPostFilter: DatasetCollectionTagPrefilterClause[] =
      postFilterRequiredTagIds.map((tagId) => ({ kind: 'hasTag', tagId }));

    if (andValueFilters !== undefined) {
      const leafMinCost = (leaf: DatasetCollectionTagLeafPrefilter): number =>
        leaf.kind === 'hasTag' ? 3 : leaf.kind === 'numericOrString' ? 4 : 6;
      const leafFullCost = (leaf: DatasetCollectionTagLeafPrefilter): number => {
        if (leaf.kind === 'hasTag') return 3;
        if (leaf.kind === 'numericOrString') return 4;
        const uniqueCount = new Set(leaf.values).size;
        return uniqueCount === 0 ? 0 : 4 + 2 * uniqueCount;
      };

      for (const clause of andValueFilters) {
        const remaining = totalBudget - usedParams;
        const remainingExists = MAX_TAG_PREFILTER_SQL_EXISTS - usedExists;
        if (clause.kind === 'orGroup') {
          if (clause.branches.length === 0) continue;
          const nonEmptyBranches = clause.branches.filter(
            (leaf) => !(leaf.kind === 'arrayAll' && new Set(leaf.values).size === 0)
          );
          if (nonEmptyBranches.length === 0) return [];
          if (nonEmptyBranches.length <= remainingExists) {
            const fullCost = nonEmptyBranches.reduce((sum, leaf) => sum + leafFullCost(leaf), 0);
            if (fullCost <= remaining) {
              plannedSqlClauses.push({ kind: 'orGroup', branches: nonEmptyBranches });
              usedParams += fullCost;
              usedExists += nonEmptyBranches.length;
              continue;
            }
            const minCost = nonEmptyBranches.reduce((sum, leaf) => sum + leafMinCost(leaf), 0);
            const arrayAllBranches = nonEmptyBranches.filter((leaf) => leaf.kind === 'arrayAll');
            if (arrayAllBranches.length > 0 && minCost <= remaining) {
              const nonArrayCost = nonEmptyBranches.reduce(
                (sum, leaf) => sum + (leaf.kind === 'arrayAll' ? 0 : leafFullCost(leaf)),
                0
              );
              const cap = Math.max(
                1,
                Math.floor(
                  (remaining - nonArrayCost - 4 * arrayAllBranches.length) /
                    (2 * arrayAllBranches.length)
                )
              );
              const actualCost = nonEmptyBranches.reduce((sum, leaf) => {
                if (leaf.kind !== 'arrayAll') return sum + leafFullCost(leaf);
                const k = Math.min(new Set(leaf.values).size, cap);
                return sum + 4 + 2 * k;
              }, 0);
              plannedSqlClauses.push({
                kind: 'orGroup',
                branches: nonEmptyBranches,
                maxArrayAllValues: cap
              });
              usedParams += actualCost;
              usedExists += nonEmptyBranches.length;
              clausesNeedingPostFilter.push(clause);
              continue;
            }
          }
          // OR 分支展开超 EXISTS 或参数预算时不拆丢分支，仅下推不漏项的 tag_id IN 预筛并保留完整内存精筛。
          const distinctTagIds = Array.from(new Set(nonEmptyBranches.map((leaf) => leaf.tagId)));
          const alreadyCoveredByRequired = distinctTagIds.some((tagId) =>
            pushedRequiredTagSet.has(tagId)
          );
          if (
            !alreadyCoveredByRequired &&
            distinctTagIds.length > 0 &&
            remainingExists >= 1 &&
            2 + distinctTagIds.length <= remaining
          ) {
            plannedSqlClauses.push({ kind: 'tagIdsPrefilter', tagIds: distinctTagIds });
            usedParams += 2 + distinctTagIds.length;
            usedExists += 1;
          }
          clausesNeedingPostFilter.push(clause);
          continue;
        }

        if (clause.kind === 'hasTag') {
          if (pushedRequiredTagSet.has(clause.tagId)) {
            continue;
          }
          const cost = leafFullCost(clause);
          if (remainingExists >= 1 && cost <= remaining) {
            plannedSqlClauses.push({ kind: 'leaf', leaf: clause });
            usedParams += cost;
            usedExists += 1;
          } else {
            clausesNeedingPostFilter.push(clause);
          }
          continue;
        }

        if (clause.kind === 'arrayAll') {
          const uniqueCount = new Set(clause.values).size;
          const fullCost = 4 + 2 * uniqueCount;
          if (remainingExists >= 1 && fullCost <= remaining) {
            plannedSqlClauses.push({ kind: 'leaf', leaf: clause });
            usedParams += fullCost;
            usedExists += 1;
          } else if (remainingExists >= 1 && remaining >= 6) {
            const cap = Math.floor((remaining - 4) / 2);
            plannedSqlClauses.push({ kind: 'leaf', leaf: clause, maxArrayAllValues: cap });
            usedParams += 4 + 2 * cap;
            usedExists += 1;
            clausesNeedingPostFilter.push(clause);
          } else {
            clausesNeedingPostFilter.push(clause);
          }
          continue;
        }

        const cost = leafFullCost(clause);
        if (remainingExists >= 1 && cost <= remaining) {
          plannedSqlClauses.push({ kind: 'leaf', leaf: clause });
          usedParams += cost;
          usedExists += 1;
        } else {
          clausesNeedingPostFilter.push(clause);
        }
      }
    }

    const matchesTagLeaf = (
      tags: readonly unknown[] | undefined,
      leaf: DatasetCollectionTagLeafPrefilter
    ): boolean => {
      if (!tags || tags.length === 0) return false;
      if (leaf.kind === 'hasTag') {
        return tags.some(
          (item) =>
            isPlainRecord(item) &&
            item.tagId === leaf.tagId &&
            Object.hasOwn(item, 'value') &&
            item.value !== undefined
        );
      }
      if (leaf.kind === 'arrayAll') {
        const uniqueValues = Array.from(new Set(leaf.values));
        if (uniqueValues.length === 0) return false;
        return tags.some((item) => {
          if (!isPlainRecord(item) || item.tagId !== leaf.tagId || !Object.hasOwn(item, 'value')) {
            return false;
          }
          const vals = Array.isArray(item.value) ? item.value : [item.value];
          const stringVals = new Set(vals.filter((v): v is string => typeof v === 'string'));
          return uniqueValues.every((v) => stringVals.has(v));
        });
      }
      return tags.some((item) => {
        if (!isPlainRecord(item) || item.tagId !== leaf.tagId || !Object.hasOwn(item, 'value')) {
          return false;
        }
        const vals = Array.isArray(item.value) ? item.value : [item.value];
        return vals.some((v) => {
          if (typeof v === 'string') return true;
          if (typeof v !== 'number' || !Number.isFinite(v)) return false;
          if (leaf.op === 'eq') return v === leaf.value;
          if (leaf.op === 'gt') return v > leaf.value;
          if (leaf.op === 'gte') return v >= leaf.value;
          if (leaf.op === 'lt') return v < leaf.value;
          return v <= leaf.value;
        });
      });
    };

    const seenIds = new Set<string>();
    const rawRows: Array<{ _id: string; tags_json: unknown }> = [];
    for (const anyTagChunk of anyTagChunks) {
      let query = executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'tags_json'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null);

      if (pushedRequiredTagIds.length === 1) {
        query = query.where(
          buildTagLeafExistsSql({
            teamId: normalizedTeamId,
            datasetId: normalizedDatasetId,
            leaf: { kind: 'hasTag', tagId: pushedRequiredTagIds[0]! }
          })
        );
      } else if (pushedRequiredTagIds.length > 1) {
        // 单条 GROUP BY HAVING 替代 N 个相关 EXISTS，避免百级必选标签触发 SeekDB 优化器超时。
        query = query.where(
          sql<SqlBool>`EXISTS (
            SELECT 1 FROM ${sql.table(DatasetCollectionTagValueTableName)} AS tv
            WHERE tv.team_id = ${normalizedTeamId}
              AND tv.dataset_id = ${normalizedDatasetId}
              AND tv.collection_id = ${sql.ref(`${DatasetCollectionTableName}._id`)}
              AND tv.tag_id IN (${sql.join(pushedRequiredTagIds.map(encodeUtf8Buffer))})
            GROUP BY tv.collection_id
            HAVING COUNT(DISTINCT tv.tag_id) = ${pushedRequiredTagIds.length}
          )`
        );
      }
      if (anyTagChunk !== undefined && anyTagChunk.length > 0) {
        query = query.where(
          sql<SqlBool>`EXISTS (
            SELECT 1 FROM ${sql.table(DatasetCollectionTagValueTableName)} AS tv
            WHERE tv.team_id = ${normalizedTeamId}
              AND tv.dataset_id = ${normalizedDatasetId}
              AND tv.collection_id = ${sql.ref(`${DatasetCollectionTableName}._id`)}
              AND tv.tag_id IN (${sql.join(anyTagChunk.map(encodeUtf8Buffer))})
          )`
        );
      }

      for (const planned of plannedSqlClauses) {
        if (planned.kind === 'leaf') {
          query = query.where(
            buildTagLeafExistsSql({
              teamId: normalizedTeamId,
              datasetId: normalizedDatasetId,
              leaf: planned.leaf,
              maxArrayAllValues: planned.maxArrayAllValues
            })
          );
        } else if (planned.kind === 'orGroup') {
          const branchSqls = planned.branches.map((leaf) =>
            buildTagLeafExistsSql({
              teamId: normalizedTeamId,
              datasetId: normalizedDatasetId,
              leaf,
              maxArrayAllValues: planned.maxArrayAllValues
            })
          );
          query = query.where((eb) => eb.or(branchSqls));
        } else {
          query = query.where(
            sql<SqlBool>`EXISTS (
              SELECT 1 FROM ${sql.table(DatasetCollectionTagValueTableName)} AS tv
              WHERE tv.team_id = ${normalizedTeamId}
                AND tv.dataset_id = ${normalizedDatasetId}
                AND tv.collection_id = ${sql.ref(`${DatasetCollectionTableName}._id`)}
                AND tv.tag_id IN (${sql.join(planned.tagIds.map(encodeUtf8Buffer))})
            )`
          );
        }
      }

      const chunkRows = await query.execute();
      for (const row of chunkRows) {
        if (!seenIds.has(row._id)) {
          seenIds.add(row._id);
          rawRows.push(row);
        }
      }
    }

    const candidates = this.parseList(
      rawRows.map((r) => ({ _id: r._id, tags: parseOptionalJson(r.tags_json) })),
      DatasetCollectionTagCandidateReadSchema
    );
    if (clausesNeedingPostFilter.length === 0) {
      return candidates;
    }
    return candidates.filter((candidate) =>
      clausesNeedingPostFilter.every((clause) =>
        clause.kind === 'orGroup'
          ? clause.branches.length === 0 ||
            clause.branches.some((leaf) => matchesTagLeaf(candidate.tags, leaf))
          : matchesTagLeaf(candidate.tags, clause)
      )
    );
  }

  async aggregateUsedTagValues({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<
    Array<{ tagId: string; values: unknown[] }>
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(`${DatasetCollectionTagValueTableName} as tv`)
      .innerJoin(`${DatasetCollectionTableName} as dc`, (join) =>
        join.onRef('dc._id', '=', 'tv.collection_id').onRef('dc.team_id', '=', 'tv.team_id')
      )
      .select([
        'tv.tag_id',
        'tv.value_type',
        'tv.str_value',
        // 带上 SHA-256 生成列，规避 utf8mb4_bin PAD SPACE 在 SELECT DISTINCT 中将 'val' 与 'val ' 折叠为同一行。
        'tv.value_hash',
        'tv.num_value',
        'tv.raw_value_json'
      ])
      .distinct()
      .where('tv.team_id', '=', normalizedTeamId)
      .where('tv.dataset_id', '=', normalizedDatasetId)
      .where('dc.delete_time', 'is', null)
      // tag_id 为 VARBINARY(512)，使用 OCTET_LENGTH > 0 保留合法纯空格标签 ID。
      .where(sql<SqlBool>`OCTET_LENGTH(tv.tag_id) > 0`)
      .where('tv.value_type', 'in', ['string', 'number', 'other'])
      .execute();

    const byTagId = new Map<string, { seen: Set<string>; values: unknown[] }>();
    for (const row of rows) {
      const tagId = decodeUtf8Buffer(row.tag_id);
      let bucket = byTagId.get(tagId);
      if (!bucket) {
        bucket = { seen: new Set<string>(), values: [] };
        byTagId.set(tagId, bucket);
      }
      let value: unknown;
      let dedupeKey: string;
      if (row.value_type === 'string' && row.str_value !== null) {
        value = row.str_value;
        dedupeKey = `s:${row.str_value}`;
      } else if (row.value_type === 'number' && row.num_value !== null) {
        value = Number(row.num_value);
        dedupeKey = `n:${value}`;
      } else if (row.value_type === 'other') {
        value = parseOceanBaseJsonColumn(row.raw_value_json);
        dedupeKey = `o:${JSON.stringify(value)}`;
      } else {
        continue;
      }
      if (!bucket.seen.has(dedupeKey)) {
        bucket.seen.add(dedupeKey);
        bucket.values.push(value);
      }
    }

    return Array.from(byTagId.entries()).map(([tagId, bucket]) => ({
      tagId,
      values: bucket.values
    }));
  }

  async listPermissionCandidates({
    filter,
    tx,
    useReadReplica = true
  }: { filter: DatasetCollectionListFilter } & DbReadOptions): Promise<
    DatasetCollectionPermissionItemDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const resolved = this.resolveListFilter(filter);
    if (resolved === null) {
      return [];
    }

    const mapRows = (
      rows: Array<{
        _id: string;
        dataset_id: string;
        tmb_id: string;
        parent_id: string | null;
        inherit_permission: number | null;
        type: string;
      }>
    ) =>
      this.parseList(
        rows.map((r) => ({
          _id: r._id,
          datasetId: r.dataset_id,
          tmbId: r.tmb_id,
          parentId: r.parent_id,
          inheritPermission: parseOceanBaseTinyIntBoolean(r.inherit_permission),
          type: r.type
        })),
        DatasetCollectionPermissionItemReadSchema
      );

    if (this.needsListParamBudgeting(resolved)) {
      const plan = this.planBudgetedListPartitions(resolved);
      // 权限候选仅投影 6 权限列；仅当 tagFilters 无法下推 SQL 时才额外补读 tags_json 做行快照复验。
      const selectCols = plan.needsTagPostFilter
        ? ([...PERMISSION_ITEM_COLUMNS, 'tags_json'] as const)
        : PERMISSION_ITEM_COLUMNS;
      const results: DatasetCollectionPermissionItemDTO[] = [];
      await this.forEachListPartitionCursorBatch(
        resolved,
        plan,
        () => executor.selectFrom(DatasetCollectionTableName).select(selectCols),
        (batch) => {
          const matched =
            plan.needsParentPostFilter || plan.needsTagPostFilter
              ? batch.filter((row) => this.matchesListPlanSnapshot(plan, row))
              : batch;
          if (matched.length > 0) {
            results.push(...mapRows(matched));
          }
        }
      );
      return results;
    }

    const rows = await this.applyListFilter(
      executor.selectFrom(DatasetCollectionTableName).select(PERMISSION_ITEM_COLUMNS),
      resolved
    ).execute();
    return mapRows(rows);
  }

  async listPage({
    filter,
    sortBy,
    sortOrder,
    offset,
    limit,
    tx,
    useReadReplica = true
  }: {
    filter: DatasetCollectionListFilter;
    sortBy: DatasetCollectionListSortBy;
    sortOrder: DatasetCollectionListSortOrder;
    offset: number;
    limit: number;
  } & DbReadOptions): Promise<DatasetCollectionListItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const resolved = this.resolveListFilter(filter);
    if (resolved === null) {
      return [];
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_LIST_LIMIT,
      maxLimit: MAX_LIST_LIMIT
    });
    // 拦截 `offset + limit` 超出安全整数范围（SQL INT64 OFFSET/LIMIT 与 top-K 窗口），空页短路。
    if (isQueryOffsetOutOfRange(safeOffset, safeLimit)) {
      return [];
    }
    const dir = sortOrder === 'desc' ? 'desc' : 'asc';
    const sortCol =
      sortBy === 'name' ? 'name_sort_key' : sortBy === 'createTime' ? 'create_time' : 'update_time';

    const mapItem = (row: {
      _id: string;
      parent_id: string | null;
      tmb_id: string;
      name: string;
      type: string;
      forbid: number | null;
      create_time: Date | null;
      update_time: Date | null;
      training_type: string | null;
      training_status: string | null;
      training_parse_status: string | null;
      file_id: string | null;
      raw_link: string | null;
      tags_json: unknown;
      external_file_id: string | null;
      api_file_id: string | null;
      sync_children: number | null;
    }) => ({
      _id: row._id,
      parentId: row.parent_id,
      tmbId: row.tmb_id,
      name: row.name,
      type: row.type,
      forbid: parseOceanBaseTinyIntBoolean(row.forbid),
      createTime: row.create_time,
      updateTime: row.update_time,
      trainingType: row.training_type,
      ...(row.training_status !== null
        ? {
            training: {
              status: row.training_status,
              ...(row.training_parse_status !== null
                ? { parse: { status: row.training_parse_status } }
                : {})
            }
          }
        : {}),
      fileId: row.file_id,
      rawLink: row.raw_link,
      tags: parseOptionalJson(row.tags_json),
      externalFileId: row.external_file_id,
      apiFileId: row.api_file_id,
      syncChildren: parseOceanBaseTinyIntBoolean(row.sync_children)
    });

    if (this.needsListParamBudgeting(resolved)) {
      const plan = this.planBudgetedListPartitions(resolved);
      const targetWindow = safeOffset + safeLimit;
      const compareEntry = (a: CollectionSortKeyRow, b: CollectionSortKeyRow) =>
        compareCollectionSortEntry(a, b, sortBy, dir);
      const listCols =
        sortBy === 'name' ? ([...LIST_ITEM_COLUMNS, 'name_sort_key'] as const) : LIST_ITEM_COLUMNS;

      // 互斥可完全下推且窗口 <= 500：每分片直接 ORDER BY ... LIMIT targetWindow 并以有界堆归并裁剪。
      if (plan.canExactCountInSql && targetWindow <= DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
        type FastListRow = Pick<
          DatasetCollectionSelectableRow,
          (typeof LIST_ITEM_COLUMNS)[number]
        > & { name_sort_key?: unknown };
        type FastHeapEntry = CollectionSortKeyRow & { row: FastListRow };
        const heap: FastHeapEntry[] = [];
        for (const partition of plan.partitions) {
          const rows = (await this.applyListPartition(
            executor.selectFrom(DatasetCollectionTableName).select(listCols),
            resolved,
            plan,
            partition
          )
            .orderBy(sortCol, dir)
            .orderBy('_id', dir)
            .limit(targetWindow)
            .execute()) as FastListRow[];
          for (const row of rows) {
            if (
              plan.tagFilters !== undefined &&
              !this.matchesListPlanSnapshot(plan, row, { recheckTags: true })
            ) {
              continue;
            }
            pushBoundedTopK({
              heap,
              item: {
                _id: row._id,
                _sortKey: sortBy === 'name' ? decodeSortKeyBuffer(row.name_sort_key) : null,
                _cMs: row.create_time?.getTime() ?? Number.NEGATIVE_INFINITY,
                _uMs: row.update_time?.getTime() ?? Number.NEGATIVE_INFINITY,
                row
              },
              limit: targetWindow,
              compare: compareEntry
            });
          }
        }
        heap.sort(compareEntry);
        return this.parseList(
          heap.slice(safeOffset, targetWindow).map((entry) => mapItem(entry.row)),
          DatasetCollectionListItemReadSchema
        );
      }

      // 需内存复验或深分页窗口 > 500：先按 _id 游标窄列扫并维护有界 top-K，再按最终页 ID 回查整行。
      const scanCols: Array<keyof DatasetCollectionSelectableRow> = ['_id', sortCol];
      if (plan.needsParentPostFilter) {
        scanCols.push('parent_id');
      }
      if (plan.tagFilters !== undefined) {
        scanCols.push('tags_json');
      }
      const keyHeap: CollectionSortKeyRow[] = [];
      await this.forEachListPartitionCursorBatch(
        resolved,
        plan,
        () => executor.selectFrom(DatasetCollectionTableName).select(scanCols),
        (batch) => {
          for (const row of batch) {
            if (
              (plan.needsParentPostFilter || plan.tagFilters !== undefined) &&
              !this.matchesListPlanSnapshot(plan, row, {
                recheckTags: plan.tagFilters !== undefined
              })
            ) {
              continue;
            }
            pushBoundedTopK({
              heap: keyHeap,
              item: {
                _id: row._id,
                _sortKey: sortBy === 'name' ? decodeSortKeyBuffer(row.name_sort_key) : null,
                _cMs:
                  sortBy === 'createTime' && row.create_time instanceof Date
                    ? row.create_time.getTime()
                    : Number.NEGATIVE_INFINITY,
                _uMs:
                  sortBy === 'updateTime' && row.update_time instanceof Date
                    ? row.update_time.getTime()
                    : Number.NEGATIVE_INFINITY
              },
              limit: targetWindow,
              compare: compareEntry
            });
          }
        }
      );
      keyHeap.sort(compareEntry);
      const pageIds = keyHeap.slice(safeOffset, targetWindow).map((entry) => entry._id);
      if (pageIds.length === 0) {
        return [];
      }

      type FetchedListRow = Pick<
        DatasetCollectionSelectableRow,
        (typeof LIST_ITEM_COLUMNS)[number]
      > & { name_sort_key?: unknown };
      const fetched: Array<CollectionSortKeyRow & { row: FetchedListRow }> = [];
      for (const chunk of this.chunkBatch(pageIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const rows = (await this.applyListScalarPredicates(
          executor.selectFrom(DatasetCollectionTableName).select(listCols),
          resolved,
          {
            includeParentsInSql: plan.pushParentsInSql,
            includeTagsInSql: plan.pushTagsInSql,
            includeAllowedInSql: false
          }
        )
          .where('_id', 'in', chunk)
          .execute()) as FetchedListRow[];
        for (const row of rows) {
          // 最终按 ID 回表不携带 parents 分片谓词，需复验所有未下推到最终 SQL 的可变作用域条件。
          if (
            !this.matchesListPlanSnapshot(plan, row, {
              recheckTags: plan.tagFilters !== undefined,
              finalFetch: true
            })
          ) {
            continue;
          }
          fetched.push({
            _id: row._id,
            _sortKey: sortBy === 'name' ? decodeSortKeyBuffer(row.name_sort_key) : null,
            _cMs: row.create_time?.getTime() ?? Number.NEGATIVE_INFINITY,
            _uMs: row.update_time?.getTime() ?? Number.NEGATIVE_INFINITY,
            row
          });
        }
      }
      fetched.sort(compareEntry);
      return this.parseList(
        fetched.map((entry) => mapItem(entry.row)),
        DatasetCollectionListItemReadSchema
      );
    }

    const rows = await this.applyListFilter(
      executor
        .selectFrom(DatasetCollectionTableName)
        .select(LIST_ITEM_COLUMNS)
        .orderBy(sortCol, dir)
        .orderBy('_id', dir)
        .offset(safeOffset)
        .limit(safeLimit),
      resolved
    ).execute();
    return this.parseList(rows.map(mapItem), DatasetCollectionListItemReadSchema);
  }

  async countByListFilter({
    filter,
    tx,
    useReadReplica = false
  }: { filter: DatasetCollectionListFilter } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const resolved = this.resolveListFilter(filter);
    if (resolved === null) {
      return 0;
    }

    if (this.needsListParamBudgeting(resolved)) {
      const plan = this.planBudgetedListPartitions(resolved);
      if (plan.canExactCountInSql) {
        let total = 0;
        for (const partition of plan.partitions) {
          const row = await this.applyListPartition(
            executor.selectFrom(DatasetCollectionTableName).select(sql<string>`COUNT(*)`.as('cnt')),
            resolved,
            plan,
            partition
          ).executeTakeFirst();
          total += Number(row?.cnt ?? 0);
        }
        return total;
      }

      const selectCols: Array<keyof DatasetCollectionSelectableRow> = ['_id'];
      if (plan.needsParentPostFilter) {
        selectCols.push('parent_id');
      }
      if (plan.needsTagPostFilter) {
        selectCols.push('tags_json');
      }
      let total = 0;
      await this.forEachListPartitionCursorBatch(
        resolved,
        plan,
        () => executor.selectFrom(DatasetCollectionTableName).select(selectCols),
        (batch) => {
          for (const row of batch) {
            if (this.matchesListPlanSnapshot(plan, row)) {
              total += 1;
            }
          }
        }
      );
      return total;
    }

    const row = await this.applyListFilter(
      executor.selectFrom(DatasetCollectionTableName).select(sql<string>`COUNT(*)`.as('cnt')),
      resolved
    ).executeTakeFirst();
    return Number(row?.cnt ?? 0);
  }

  async findArchiveItemsByIds({
    teamId,
    datasetId,
    collectionIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionArchiveItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(collectionIds);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionArchiveItemDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'parent_id', 'name', 'type', 'file_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            parentId: r.parent_id,
            name: r.name,
            type: r.type,
            fileId: r.file_id
          })),
          DatasetCollectionArchiveItemReadSchema
        )
      );
    }
    return results;
  }

  async *iterateArchiveItemsByParentIds({
    teamId,
    datasetId,
    parentIds,
    batchSize = DEFAULT_ARCHIVE_BATCH_SIZE,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    parentIds: readonly string[];
    batchSize?: number;
  } & DbReadOptions): AsyncGenerator<DatasetCollectionArchiveItemDTO> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validParentIds = toUniqueEntityIds(parentIds);
    const safeBatchSize = clampQueryLimit(batchSize, {
      defaultLimit: DEFAULT_ARCHIVE_BATCH_SIZE,
      maxLimit: 5000
    });
    if (normalizedTeamId === null || normalizedDatasetId === null || validParentIds.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(validParentIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let cursor: string | undefined;
      while (true) {
        let query = executor
          .selectFrom(DatasetCollectionTableName)
          .select(['_id', 'parent_id', 'name', 'type', 'file_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('delete_time', 'is', null)
          .where('parent_id', 'in', chunk)
          .orderBy('_id', 'asc')
          .limit(safeBatchSize);
        if (cursor !== undefined) {
          query = query.where('_id', '>', cursor);
        }
        const rows = await query.execute();
        if (rows.length === 0) break;
        cursor = rows[rows.length - 1]!._id;
        yield* this.parseList(
          rows.map((r) => ({
            _id: r._id,
            parentId: r.parent_id,
            name: r.name,
            type: r.type,
            fileId: r.file_id
          })),
          DatasetCollectionArchiveItemReadSchema
        );
        if (rows.length < safeBatchSize) break;
      }
    }
  }

  async listAuditDisplaysByIds({
    teamId,
    ids,
    datasetId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    ids: readonly string[];
    datasetId?: string;
  } & DbReadOptions): Promise<DatasetCollectionAuditDisplayDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    // 严格校验 teamId：非法 teamId 抛错，防止审计补查误标 deleted: true。
    const validTeamId = this.normalizeId(EntityIdStringSchema.parse(teamId));
    const normalizedDatasetId =
      datasetId !== undefined ? this.tryNormalizeId(datasetId) : undefined;
    const validIds = toUniqueEntityIds(ids);
    if (normalizedDatasetId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionAuditDisplayDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      let query = executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'name', 'type', 'dataset_id'])
        .where('team_id', '=', validTeamId)
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null);
      if (normalizedDatasetId !== undefined)
        query = query.where('dataset_id', '=', normalizedDatasetId);
      const rows = await query.execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({ _id: r._id, name: r.name, type: r.type, datasetId: r.dataset_id })),
          DatasetCollectionAuditDisplayReadSchema
        )
      );
    }
    return results;
  }

  async listTagSnapshotsByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<
    DatasetCollectionTagSnapshotDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: DatasetCollectionTagSnapshotDTO[] = [];
    for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'dataset_id', 'tags_json'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((r) => ({
            _id: r._id,
            datasetId: r.dataset_id,
            tags: parseOptionalJson(r.tags_json)
          })),
          DatasetCollectionTagSnapshotReadSchema
        )
      );
    }
    return results;
  }

  async listByTagOptionValues({
    teamId,
    datasetId,
    tagId,
    optionValues,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    tagId: string;
    optionValues: readonly string[];
  } & DbReadOptions): Promise<DatasetCollectionTagCandidateDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const uniqueValues = Array.from(new Set(optionValues));
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      !tagId ||
      uniqueValues.length === 0
    ) {
      return [];
    }

    const tagCandidates = buildTagIdCandidates(tagId);
    const seenIds = new Set<string>();
    const results: DatasetCollectionTagCandidateDTO[] = [];

    for (const chunk of chunkOceanBaseByParamBudget({
      items: uniqueValues,
      estimateParams: () => 2,
      maxParams: DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 16
    })) {
      const hashes = chunk.map(hashUtf8Sha256);
      const rows = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'tags_json'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where(
          sql<SqlBool>`EXISTS (
            SELECT 1 FROM ${sql.table(DatasetCollectionTagValueTableName)} AS tv
            WHERE tv.team_id = ${normalizedTeamId}
              AND tv.dataset_id = ${normalizedDatasetId}
              AND tv.collection_id = ${sql.ref(`${DatasetCollectionTableName}._id`)}
              AND tv.tag_id IN (${sql.join(tagCandidates.map(encodeUtf8Buffer))})
              AND tv.value_type = 'string'
              AND tv.value_hash IN (${sql.join(hashes)})
              AND CAST(tv.str_value AS BINARY) IN (${sql.join(chunk.map(sqlOceanBaseBinary))})
          )`
        )
        .execute();
      for (const parsed of this.parseList(
        rows.map((r) => ({ _id: r._id, tags: parseOptionalJson(r.tags_json) })),
        DatasetCollectionTagCandidateReadSchema
      )) {
        if (!seenIds.has(parsed._id)) {
          seenIds.add(parsed._id);
          results.push(parsed);
        }
      }
    }
    return results;
  }

  async pullTagsByTagIds({
    teamId,
    datasetId,
    tagIds,
    tx
  }: {
    teamId: string;
    datasetId: string;
    tagIds: readonly string[];
  } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const candidates = Array.from(new Set(tagIds.filter(Boolean).flatMap(buildTagIdCandidates)));
    if (normalizedTeamId === null || normalizedDatasetId === null || candidates.length === 0) {
      return;
    }
    const candidateSet = new Set(candidates);

    await writeTx.run(async (activeExecutor) => {
      const targetIdsSet = new Set<string>();
      for (const tagChunk of this.chunkBatch(candidates, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const matched = await activeExecutor
          .selectFrom(DatasetCollectionTagValueTableName)
          .select(['collection_id'])
          .distinct()
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('tag_id', 'in', tagChunk.map(encodeUtf8Buffer))
          .execute();
        matched.forEach((r) => targetIdsSet.add(r.collection_id));
      }
      const targetIds = Array.from(targetIdsSet);
      if (targetIds.length === 0) return;

      for (const chunk of this.chunkBatch(targetIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const rows = await activeExecutor
          .selectFrom(DatasetCollectionTableName)
          .select(['_id', 'tags_json'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('delete_time', 'is', null)
          .where('_id', 'in', chunk)
          .forUpdate()
          .execute();

        const updatedIds: string[] = [];
        for (const row of rows) {
          const parsedTags = parseOptionalJson(row.tags_json);
          if (!Array.isArray(parsedTags)) continue;
          const nextTags = parsedTags.filter(
            (entry) =>
              !(
                isPlainRecord(entry) &&
                typeof entry.tagId === 'string' &&
                candidateSet.has(entry.tagId)
              )
          );
          if (nextTags.length !== parsedTags.length) {
            await activeExecutor
              .updateTable(DatasetCollectionTableName)
              .set({ tags_json: sqlOceanBaseJson(nextTags) })
              .where('_id', '=', row._id)
              .limit(1)
              .executeTakeFirst();
            updatedIds.push(row._id);
          }
        }
        if (updatedIds.length > 0) {
          for (const tagChunk of this.chunkBatch(candidates, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
            await activeExecutor
              .deleteFrom(DatasetCollectionTagValueTableName)
              .where('collection_id', 'in', updatedIds)
              .where('tag_id', 'in', tagChunk.map(encodeUtf8Buffer))
              .execute();
          }
        }
      }
    });
  }

  async setTagsById({
    id,
    teamId,
    tags,
    tx
  }: {
    id: string;
    teamId: string;
    tags: readonly DatasetCollectionStoredTag[];
  } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return;
    }

    await writeTx.run(async (activeExecutor, activeTx) => {
      const existing = await activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'dataset_id'])
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .forUpdate()
        .limit(1)
        .executeTakeFirst();
      if (!existing) {
        return;
      }
      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set({ tags_json: sqlOceanBaseJson([...tags]) })
        .where('_id', '=', normalizedId)
        .limit(1)
        .executeTakeFirst();
      await this.replaceTagValuesForCollection({
        executor: activeExecutor,
        tx: activeTx,
        teamId: normalizedTeamId,
        datasetId: existing.dataset_id,
        collectionId: normalizedId,
        tags
      });
    });
  }

  async bulkSetTags({
    teamId,
    updates,
    tx
  }: {
    teamId: string;
    updates: readonly { id: string; tags: readonly DatasetCollectionStoredTag[] }[];
  } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || updates.length === 0) {
      return;
    }

    const validUpdates = updates.flatMap((item) => {
      const colId = this.tryNormalizeId(item.id);
      return colId !== null ? [{ colId, tags: [...item.tags] }] : [];
    });
    if (validUpdates.length === 0) {
      return;
    }

    await writeTx.run(async (activeExecutor, activeTx) => {
      for (const item of validUpdates) {
        const existing = await activeExecutor
          .selectFrom(DatasetCollectionTableName)
          .select(['_id', 'dataset_id'])
          .where('_id', '=', item.colId)
          .where('team_id', '=', normalizedTeamId)
          .where('delete_time', 'is', null)
          .forUpdate()
          .limit(1)
          .executeTakeFirst();
        if (!existing) {
          continue;
        }
        await activeExecutor
          .updateTable(DatasetCollectionTableName)
          .set({ tags_json: sqlOceanBaseJson(item.tags) })
          .where('_id', '=', item.colId)
          .limit(1)
          .executeTakeFirst();
        await this.replaceTagValuesForCollection({
          executor: activeExecutor,
          tx: activeTx,
          teamId: normalizedTeamId,
          datasetId: existing.dataset_id,
          collectionId: item.colId,
          tags: item.tags
        });
      }
    });
  }

  /* ============ 6. 文档训练状态机与对账 ============ */

  async findTrainingStatusById({
    id,
    teamId,
    datasetId,
    includeRunning = false,
    tx,
    useReadReplica = false
  }: {
    id: string;
    teamId: string;
    datasetId: string;
    includeRunning?: boolean;
  } & DbReadOptions): Promise<DatasetCollectionTrainingStatusDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedId === null || normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(
        includeRunning
          ? ['_id', 'training_status', 'training_parse_status', 'training_run_id', 'training_json']
          : ['_id', 'training_status', 'training_parse_status']
      )
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    if (!row) return null;

    if (row.training_status === null) {
      return this.parseNullable({ _id: row._id }, DatasetCollectionTrainingStatusReadSchema);
    }
    const rawJson =
      includeRunning && 'training_json' in row ? parseOptionalJson(row.training_json) : undefined;
    const runningItems =
      includeRunning && isPlainRecord(rawJson) && rawJson.runningItems !== undefined
        ? rawJson.runningItems
        : undefined;
    return this.parseNullable(
      {
        _id: row._id,
        training: {
          status: row.training_status,
          ...(row.training_parse_status !== null
            ? { parse: { status: row.training_parse_status } }
            : {}),
          ...(includeRunning && 'training_run_id' in row && row.training_run_id !== null
            ? { runId: row.training_run_id }
            : {}),
          ...(runningItems !== undefined ? { runningItems } : {})
        }
      },
      DatasetCollectionTrainingStatusReadSchema
    );
  }

  private mapAdmissionRow(row: {
    _id: string;
    name: string;
    file_id: string | null;
    training_status: string | null;
    training_usage_id: string | null;
    training_revision: number | string | null;
    training_parse_status: string | null;
    training_parse_clear_before_promote: number | null;
    training_parse_raw_text_s3_key: string | null;
    training_parse_run_id: string | null;
  }) {
    return {
      _id: row._id,
      name: row.name,
      fileId: row.file_id,
      ...(row.training_status !== null
        ? {
            training: {
              status: row.training_status,
              usageId: row.training_usage_id,
              revision: parseOceanBaseIntegerColumn(row.training_revision),
              ...(row.training_parse_status !== null
                ? {
                    parse: {
                      status: row.training_parse_status,
                      clearBeforePromote: parseOceanBaseTinyIntBoolean(
                        row.training_parse_clear_before_promote
                      ),
                      rawTextS3Key: row.training_parse_raw_text_s3_key,
                      parseRunId: row.training_parse_run_id
                    }
                  }
                : {})
            }
          }
        : {})
    };
  }

  async findTrainingAdmissionById({
    id,
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    datasetId: string;
  } & DbReadOptions): Promise<DatasetCollectionTrainingAdmissionDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedId === null || normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetCollectionTableName)
      .select([
        '_id',
        'name',
        'file_id',
        'training_status',
        'training_usage_id',
        'training_revision',
        'training_parse_status',
        'training_parse_clear_before_promote',
        'training_parse_raw_text_s3_key',
        'training_parse_run_id'
      ])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return row
      ? this.parseNullable(this.mapAdmissionRow(row), DatasetCollectionTrainingAdmissionReadSchema)
      : null;
  }

  async listRebuildCollections({
    teamId,
    datasetId,
    collectionId,
    inclusive,
    limit,
    tx
  }: Parameters<DatasetCollectionRepository['listRebuildCollections']>[0]): Promise<
    DatasetCollectionTrainingAdmissionDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica: false });
    const normalizedTeamId = this.normalizeId(EntityIdStringSchema.parse(teamId));
    const normalizedDatasetId = this.normalizeId(EntityIdStringSchema.parse(datasetId));
    const normalizedCollectionId =
      collectionId !== undefined
        ? this.normalizeId(EntityIdStringSchema.parse(collectionId))
        : undefined;

    let query = executor
      .selectFrom(DatasetCollectionTableName)
      .select([
        '_id',
        'name',
        'file_id',
        'training_status',
        'training_usage_id',
        'training_revision',
        'training_parse_status',
        'training_parse_clear_before_promote',
        'training_parse_raw_text_s3_key',
        'training_parse_run_id'
      ])
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null);
    if (normalizedCollectionId !== undefined) {
      query = query.where('_id', inclusive ? '>=' : '>', normalizedCollectionId);
    }
    const effectiveLimit = limit < 0 ? Math.abs(limit) : limit;
    if (effectiveLimit > 0) {
      query = query.limit(effectiveLimit);
    }
    const rows = await query.orderBy('_id', 'asc').execute();
    return rows.map((row) =>
      this.parseRow(this.mapAdmissionRow(row), DatasetCollectionTrainingAdmissionReadSchema)
    );
  }

  async findActiveTrainingForReconcile({
    collectionId,
    tx
  }: { collectionId: string } & DbReadOptions): Promise<DatasetCollectionReconcileDTO | null> {
    const executor = this.readDb({ tx, useReadReplica: false });
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedColId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id', 'team_id', 'dataset_id', ...TRAINING_COLUMNS])
      .where('_id', '=', normalizedColId)
      .where('delete_time', 'is', null)
      .where('training_status', '=', 'active')
      .limit(1)
      .executeTakeFirst();
    return row
      ? this.parseNullable(
          {
            _id: row._id,
            teamId: row.team_id,
            datasetId: row.dataset_id,
            training: buildTrainingObject(row)
          },
          DatasetCollectionReconcileReadSchema
        )
      : null;
  }

  async lockActiveTrainingForReconcile({
    collectionId,
    tx
  }: { collectionId: string } & DbWriteOptions): Promise<DatasetCollectionReconcileLockDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedColId === null) {
      return null;
    }

    return writeTx.run(async (activeExecutor) => {
      const res = await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set({ training_revision: sql`${sql.ref('training_revision')} + 1` })
        .where('_id', '=', normalizedColId)
        .where('delete_time', 'is', null)
        .where('training_status', '=', 'active')
        .limit(1)
        .executeTakeFirst();
      if ((res.numUpdatedRows ?? 0n) === 0n) {
        return null;
      }
      const row = await activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', ...TRAINING_COLUMNS])
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
      return row
        ? this.parseNullable(
            { _id: row._id, training: buildTrainingObject(row) },
            DatasetCollectionReconcileLockReadSchema
          )
        : null;
    });
  }

  async findActiveTrainingParseState({
    collectionId,
    runId,
    tx
  }: Parameters<DatasetCollectionRepository['findActiveTrainingParseState']>[0]): ReturnType<
    DatasetCollectionRepository['findActiveTrainingParseState']
  > {
    const executor = this.readDb({ tx, useReadReplica: false });
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedColId === null || !runId) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(TRAINING_COLUMNS)
      .where('_id', '=', normalizedColId)
      .where('delete_time', 'is', null)
      .where('training_status', '=', 'active')
      .where(
        sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
      )
      .limit(1)
      .executeTakeFirst();
    if (!row) {
      return null;
    }
    const training = buildTrainingObject(row);
    const parse = training && isPlainRecord(training.parse) ? training.parse : undefined;
    const active = parse?.status === 'active';
    const parseRunId =
      active && typeof parse?.parseRunId === 'string' && parse.parseRunId
        ? parse.parseRunId
        : undefined;
    const rawStagedCount = parse?.stagedCount;
    let stagedCount: number | undefined;
    if (parseRunId !== undefined && rawStagedCount !== undefined && rawStagedCount !== null) {
      if (
        typeof rawStagedCount !== 'number' ||
        !Number.isInteger(rawStagedCount) ||
        rawStagedCount < 0
      ) {
        throw new Error(
          `Corrupted training.parse.stagedCount on collection ${collectionId}: ${String(rawStagedCount)}`
        );
      }
      stagedCount = rawStagedCount;
    }
    const rawNextPromoteSeq = parse?.nextPromoteSeq;
    let nextPromoteSeq: number | undefined;
    if (parseRunId !== undefined && rawNextPromoteSeq !== undefined && rawNextPromoteSeq !== null) {
      if (
        typeof rawNextPromoteSeq !== 'number' ||
        !Number.isInteger(rawNextPromoteSeq) ||
        rawNextPromoteSeq < 0
      ) {
        throw new Error(
          `Corrupted training.parse.nextPromoteSeq on collection ${collectionId}: ${String(rawNextPromoteSeq)}`
        );
      }
      nextPromoteSeq = rawNextPromoteSeq;
    }
    const rawTextS3Key =
      active && typeof parse?.rawTextS3Key === 'string' && parse.rawTextS3Key
        ? parse.rawTextS3Key
        : undefined;
    const pendingName =
      active && typeof parse?.pendingName === 'string' ? parse.pendingName : undefined;
    const clearBeforePromote = active && parse?.clearBeforePromote === true ? true : undefined;
    const pendingHashRawText =
      parseRunId !== undefined && typeof parse?.pendingHashRawText === 'string'
        ? parse.pendingHashRawText
        : undefined;
    return {
      active,
      ...(parseRunId !== undefined ? { parseRunId } : {}),
      ...(stagedCount !== undefined ? { stagedCount } : {}),
      ...(nextPromoteSeq !== undefined ? { nextPromoteSeq } : {}),
      ...(pendingHashRawText !== undefined ? { pendingHashRawText } : {}),
      ...(rawTextS3Key !== undefined ? { rawTextS3Key } : {}),
      ...(pendingName !== undefined ? { pendingName } : {}),
      ...(clearBeforePromote !== undefined ? { clearBeforePromote } : {})
    };
  }

  async claimTrainingRun({
    collectionId,
    runId,
    tx
  }: {
    collectionId: string;
    runId: string;
  } & DbWriteOptions): Promise<DatasetCollectionDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedColId === null || !runId) {
      return null;
    }

    return writeTx.run(async (activeExecutor) => {
      const existing = await activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(FULL_SELECT_COLUMNS)
        .where('_id', '=', normalizedColId)
        .where('delete_time', 'is', null)
        .where('training_status', '=', 'active')
        .forUpdate()
        .limit(1)
        .executeTakeFirst();
      if (!existing) {
        return null;
      }

      const training = buildTrainingObject(existing) ?? {};
      const nextTraining: Record<string, unknown> = {
        ...training,
        runId,
        revision: Number(parseOceanBaseIntegerColumn(existing.training_revision) ?? 0) + 1
      };
      delete nextTraining.runningItems;
      const plainTraining = extractPlainTrainingColumns(nextTraining);
      const serialized = serializeTrainingColumns(nextTraining);

      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set(serialized)
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();

      return this.parseNullable(
        this.mapFullRow({
          ...existing,
          ...plainTraining,
          training_json: nextTraining
        })
      );
    });
  }

  async lockTrainingRun({
    collectionId,
    runId,
    teamId,
    datasetId,
    usageId,
    tx
  }: {
    collectionId: string;
    runId: string;
    teamId?: string;
    datasetId?: string;
    usageId?: string;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedColId = this.tryNormalizeId(collectionId);
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const normalizedDatasetId =
      datasetId !== undefined ? this.tryNormalizeId(datasetId) : undefined;
    if (
      normalizedColId === null ||
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      !runId
    ) {
      return false;
    }

    let query = executor
      .updateTable(DatasetCollectionTableName)
      .set({ training_revision: sql`${sql.ref('training_revision')} + 1` })
      .where('_id', '=', normalizedColId)
      .where('delete_time', 'is', null)
      .where('training_status', '=', 'active')
      .where(
        sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
      );
    if (normalizedTeamId !== undefined) query = query.where('team_id', '=', normalizedTeamId);
    if (normalizedDatasetId !== undefined)
      query = query.where('dataset_id', '=', normalizedDatasetId);
    if (usageId !== undefined) query = query.where('training_usage_id', '=', usageId);
    const res = await query.limit(1).executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) > 0n;
  }

  async existsOwnedTrainingRun({
    collectionId,
    runId,
    teamId,
    datasetId,
    usageId,
    tx
  }: {
    collectionId: string;
    runId: string;
    teamId?: string;
    datasetId?: string;
    usageId?: string;
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica: false });
    const normalizedColId = this.tryNormalizeId(collectionId);
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const normalizedDatasetId =
      datasetId !== undefined ? this.tryNormalizeId(datasetId) : undefined;
    if (
      normalizedColId === null ||
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      !runId
    ) {
      return false;
    }

    let query = executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id'])
      .where('_id', '=', normalizedColId)
      .where('delete_time', 'is', null)
      .where('training_status', '=', 'active')
      .where(
        sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
      );
    if (normalizedTeamId !== undefined) query = query.where('team_id', '=', normalizedTeamId);
    if (normalizedDatasetId !== undefined)
      query = query.where('dataset_id', '=', normalizedDatasetId);
    if (usageId !== undefined) query = query.where('training_usage_id', '=', usageId);
    const row = await query.limit(1).executeTakeFirst();
    return row !== undefined;
  }

  async markTrainingItemRunning({
    collectionId,
    runId,
    itemId,
    stage,
    tx
  }: {
    collectionId: string;
    runId: string;
    itemId: string;
    stage: TrainingModeEnum;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedColId === null || !runId || !itemId) {
      return false;
    }

    return writeTx.run(async (activeExecutor) => {
      const existing = await activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(TRAINING_COLUMNS)
        .where('_id', '=', normalizedColId)
        .where('delete_time', 'is', null)
        .where('training_status', '=', 'active')
        .where(
          sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
        )
        .forUpdate()
        .limit(1)
        .executeTakeFirst();
      if (!existing) {
        return false;
      }
      const training = buildTrainingObject(existing) ?? {};
      const runningItems = isPlainRecord(training.runningItems) ? { ...training.runningItems } : {};
      runningItems[itemId] = stage;
      training.runningItems = runningItems;
      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set({ training_json: sqlOceanBaseJson(training) })
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
      return true;
    });
  }

  async clearTrainingProgress({
    collectionId,
    runId,
    itemId,
    tx
  }: {
    collectionId: string;
    runId: string;
    itemId?: string;
  } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedColId === null || !runId) {
      return;
    }

    await writeTx.run(async (activeExecutor) => {
      const existing = await activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(TRAINING_COLUMNS)
        .where('_id', '=', normalizedColId)
        .where('delete_time', 'is', null)
        .where('training_status', '=', 'active')
        .where(
          sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
        )
        .forUpdate()
        .limit(1)
        .executeTakeFirst();
      if (!existing) {
        return;
      }
      const training = buildTrainingObject(existing) ?? {};
      if (itemId === undefined) {
        delete training.runId;
        delete training.runningItems;
      } else if (isPlainRecord(training.runningItems)) {
        const nextRunning = { ...training.runningItems };
        delete nextRunning[itemId];
        training.runningItems = nextRunning;
      }
      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set(serializeTrainingColumns(training))
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
    });
  }

  async failTrainingParse({
    collectionId,
    runId,
    errorMsg,
    expectedParseRunId,
    tx
  }: {
    collectionId: string;
    runId: string;
    errorMsg: string;
    expectedParseRunId?: string;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedColId === null || !runId) {
      return false;
    }

    return writeTx.run(async (activeExecutor) => {
      let query = activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(TRAINING_COLUMNS)
        .where('_id', '=', normalizedColId)
        .where('delete_time', 'is', null)
        .where('training_status', '=', 'active')
        .where(
          sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
        )
        .where('training_parse_status', '=', 'active');
      query =
        expectedParseRunId !== undefined
          ? query.where(
              sql<SqlBool>`CAST(${sql.ref('training_parse_run_id')} AS BINARY) = ${sqlOceanBaseBinary(expectedParseRunId)}`
            )
          : query.where('training_parse_run_id', 'is', null);
      const existing = await query.forUpdate().limit(1).executeTakeFirst();
      if (!existing) {
        return false;
      }
      const training = buildTrainingObject(existing) ?? {};
      const parse = isPlainRecord(training.parse) ? { ...training.parse } : {};
      parse.status = 'error';
      parse.errorMsg = errorMsg;
      training.parse = parse;
      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set(serializeTrainingColumns(training))
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
      return true;
    });
  }

  async commitTrainingParseStaging({
    collectionId,
    runId,
    parseRunId,
    stagedCount,
    retrainSettings,
    update,
    tx
  }: Parameters<DatasetCollectionRepository['commitTrainingParseStaging']>[0]): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (
      normalizedColId === null ||
      !runId ||
      !parseRunId ||
      !Number.isInteger(stagedCount) ||
      stagedCount < 0
    ) {
      return false;
    }

    const settings = retrainSettings
      ? DatasetRetrainSettingsSchema.parse(retrainSettings)
      : undefined;
    const { hashRawText: pendingHashRawText, ...nonHashUpdate } = update ?? {};

    return writeTx.run(async (activeExecutor) => {
      let query = activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(TRAINING_COLUMNS)
        .where('_id', '=', normalizedColId)
        .where('delete_time', 'is', null)
        .where('training_status', '=', 'active')
        .where(
          sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
        )
        .where('training_parse_status', '=', 'active')
        .where('training_parse_run_id', 'is', null);
      if (stagedCount === 0) {
        query = query.where('training_parse_clear_before_promote', '=', 1);
      }
      const existing = await query.forUpdate().limit(1).executeTakeFirst();
      if (!existing) {
        return false;
      }

      const training = buildTrainingObject(existing) ?? {};
      const parse = isPlainRecord(training.parse) ? { ...training.parse } : {};
      parse.parseRunId = parseRunId;
      parse.stagedCount = stagedCount;
      parse.nextPromoteSeq = 0;
      if (pendingHashRawText !== undefined) {
        parse.pendingHashRawText = pendingHashRawText;
      }
      delete parse.retrainSettings;
      delete parse.rawTextS3Key;
      delete parse.pendingName;
      training.parse = parse;
      training.revision = Number(parseOceanBaseIntegerColumn(existing.training_revision) ?? 0) + 1;

      const updateSet: Record<string, unknown> = {
        ...buildParseCollectionUpdateSet(nonHashUpdate),
        ...serializeTrainingColumns(training)
      };

      if (settings) {
        if (settings.customPdfParse !== undefined) {
          updateSet.custom_pdf_parse = settings.customPdfParse ? 1 : 0;
        }
        if (settings.metadata !== undefined) {
          updateSet.metadata_json = sqlOceanBaseJson(settings.metadata);
        }
        for (const [key, col] of Object.entries(CHUNK_SETTING_FIELD_TO_COL)) {
          const val = settings[key as keyof typeof settings];
          if (val === undefined) {
            updateSet[col] = null;
          } else if (BOOLEAN_CHUNK_SETTING_KEYS.has(key)) {
            updateSet[col] = val ? 1 : 0;
          } else if (typeof val === 'string') {
            updateSet[col] = sqlOceanBaseUtf8Bin(val);
          } else {
            updateSet[col] = val;
          }
        }
      }

      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set(updateSet)
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
      return true;
    });
  }

  async markTrainingParseFormalMutated({
    collectionId,
    runId,
    parseRunId,
    tx
  }: {
    collectionId: string;
    runId: string;
    parseRunId: string;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedColId === null || !runId || !parseRunId) {
      return false;
    }

    const res = await executor
      .updateTable(DatasetCollectionTableName)
      .set({
        parse_incomplete: 1,
        hash_raw_text: null
      })
      .where('_id', '=', normalizedColId)
      .where('delete_time', 'is', null)
      .where('training_status', '=', 'active')
      .where(
        sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
      )
      .where('training_parse_status', '=', 'active')
      .where(
        sql<SqlBool>`CAST(${sql.ref('training_parse_run_id')} AS BINARY) = ${sqlOceanBaseBinary(parseRunId)}`
      )
      .limit(1)
      .executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) > 0n;
  }

  async finishTrainingParseClearing({
    collectionId,
    runId,
    parseRunId,
    completeParse = false,
    hashRawText,
    tx
  }: {
    collectionId: string;
    runId: string;
    parseRunId: string;
    completeParse?: boolean;
    hashRawText?: string;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedColId === null || !runId || !parseRunId) {
      return false;
    }

    return writeTx.run(async (activeExecutor) => {
      const existing = await activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(TRAINING_COLUMNS)
        .where('_id', '=', normalizedColId)
        .where('delete_time', 'is', null)
        .where('training_status', '=', 'active')
        .where(
          sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
        )
        .where('training_parse_status', '=', 'active')
        .where(
          sql<SqlBool>`CAST(${sql.ref('training_parse_run_id')} AS BINARY) = ${sqlOceanBaseBinary(parseRunId)}`
        )
        .where('training_parse_clear_before_promote', '=', 1)
        .forUpdate()
        .limit(1)
        .executeTakeFirst();
      if (!existing) {
        return false;
      }

      const training = buildTrainingObject(existing) ?? {};
      training.revision = Number(parseOceanBaseIntegerColumn(existing.training_revision) ?? 0) + 1;
      const updateSet: Record<string, unknown> = {};

      if (completeParse) {
        if (hashRawText !== undefined) updateSet.hash_raw_text = sqlOceanBaseUtf8Bin(hashRawText);
        updateSet.parse_incomplete = null;
        delete training.parse;
      } else {
        updateSet.parse_incomplete = 1;
        updateSet.hash_raw_text = null;
        if (isPlainRecord(training.parse)) {
          const nextParse = { ...training.parse };
          delete nextParse.clearBeforePromote;
          training.parse = nextParse;
        }
      }

      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set({
          ...updateSet,
          ...serializeTrainingColumns(training)
        })
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
      return true;
    });
  }

  async advanceTrainingParsePromotion({
    collectionId,
    runId,
    parseRunId,
    expectedNextSeq,
    nextSeq,
    tx
  }: {
    collectionId: string;
    runId: string;
    parseRunId: string;
    expectedNextSeq: number;
    nextSeq: number;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (
      normalizedColId === null ||
      !runId ||
      !parseRunId ||
      !Number.isInteger(expectedNextSeq) ||
      expectedNextSeq < 0 ||
      !Number.isInteger(nextSeq) ||
      nextSeq <= expectedNextSeq
    ) {
      return false;
    }

    return writeTx.run(async (activeExecutor) => {
      let query = activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(TRAINING_COLUMNS)
        .where('_id', '=', normalizedColId)
        .where('delete_time', 'is', null)
        .where('training_status', '=', 'active')
        .where(
          sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
        )
        .where('training_parse_status', '=', 'active')
        .where(
          sql<SqlBool>`CAST(${sql.ref('training_parse_run_id')} AS BINARY) = ${sqlOceanBaseBinary(parseRunId)}`
        )
        .where(
          sql<SqlBool>`(training_parse_clear_before_promote IS NULL OR training_parse_clear_before_promote != 1)`
        );
      query =
        expectedNextSeq === 0
          ? query.where(
              sql<SqlBool>`(training_parse_next_promote_seq = 0 OR training_parse_next_promote_seq IS NULL)`
            )
          : query.where('training_parse_next_promote_seq', '=', expectedNextSeq);
      const existing = await query.forUpdate().limit(1).executeTakeFirst();
      if (!existing) {
        return false;
      }

      const training = buildTrainingObject(existing) ?? {};
      const parse = isPlainRecord(training.parse) ? { ...training.parse } : {};
      parse.nextPromoteSeq = nextSeq;
      training.parse = parse;

      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set({
          parse_incomplete: 1,
          hash_raw_text: null,
          ...serializeTrainingColumns(training)
        })
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
      return true;
    });
  }

  async isTrainingParseRunProtected({
    collectionId,
    parseRunId,
    trainingRunId,
    tx
  }: {
    collectionId: string;
    parseRunId: string;
    trainingRunId?: string;
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica: false });
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedColId === null || !parseRunId) {
      return false;
    }

    const row = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id'])
      .where('_id', '=', normalizedColId)
      .where('delete_time', 'is', null)
      .where((eb) => {
        const branches = [
          eb.and([
            eb('training_parse_status', '=', 'active'),
            sql<SqlBool>`CAST(${sql.ref('training_parse_run_id')} AS BINARY) = ${sqlOceanBaseBinary(parseRunId)}`
          ])
        ];
        if (trainingRunId) {
          branches.push(
            eb.and([
              eb('training_status', '=', 'active'),
              sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(trainingRunId)}`,
              eb('training_parse_status', '=', 'active'),
              eb('training_parse_run_id', 'is', null)
            ])
          );
        }
        return eb.or(branches);
      })
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  async completeTrainingParse({
    collectionId,
    runId,
    expectedParseRunId,
    update,
    tx
  }: {
    collectionId: string;
    runId: string;
    expectedParseRunId?: string;
    update?: (
      | { name?: undefined; nameSortKey?: undefined }
      | { name: string; nameSortKey: string }
    ) & {
      rawTextLength?: number;
      hashRawText?: string;
      updateTime?: Date;
    };
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedColId === null || !runId) {
      return false;
    }

    return writeTx.run(async (activeExecutor) => {
      let query = activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(TRAINING_COLUMNS)
        .where('_id', '=', normalizedColId)
        .where('delete_time', 'is', null)
        .where('training_status', '=', 'active')
        .where(
          sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
        )
        .where('training_parse_status', '=', 'active');
      if (expectedParseRunId !== undefined) {
        query = query
          .where(
            sql<SqlBool>`CAST(${sql.ref('training_parse_run_id')} AS BINARY) = ${sqlOceanBaseBinary(expectedParseRunId)}`
          )
          .where(
            sql<SqlBool>`(training_parse_clear_before_promote IS NULL OR training_parse_clear_before_promote != 1)`
          );
      } else {
        query = query.where('training_parse_run_id', 'is', null);
      }
      const existing = await query.forUpdate().limit(1).executeTakeFirst();
      if (!existing) {
        return false;
      }

      const training = buildTrainingObject(existing) ?? {};
      delete training.parse;
      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set({
          ...buildParseCollectionUpdateSet(update),
          parse_incomplete: null,
          ...serializeTrainingColumns(training)
        })
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
      return true;
    });
  }

  async existsTrainingParseInDataset({
    teamId,
    datasetId,
    activeOnly = false,
    tx
  }: {
    teamId: string;
    datasetId: string;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica: false });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return false;
    }

    let query = executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null);
    query = activeOnly
      ? query.where('training_status', '=', 'active').where('training_parse_status', '=', 'active')
      : query.where('training_parse_status', 'is not', null);
    const row = await query.limit(1).executeTakeFirst();
    return row !== undefined;
  }

  async findTrainingParseTaskById({
    id,
    scope,
    tx,
    useReadReplica
  }: {
    id: string;
    scope?: { teamId: string; datasetId: string; collectionId: string };
  } & DbReadOptions): Promise<DatasetCollectionParseTaskDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    if (scope !== undefined && scope.collectionId.toLowerCase() !== id.toLowerCase()) {
      return null;
    }
    const normalizedTeamId = scope !== undefined ? this.tryNormalizeId(scope.teamId) : undefined;
    const normalizedDatasetId =
      scope !== undefined ? this.tryNormalizeId(scope.datasetId) : undefined;
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    let query = executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id', 'team_id', 'dataset_id'])
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null)
      .where('training_parse_status', 'is not', null);
    if (normalizedTeamId !== undefined) query = query.where('team_id', '=', normalizedTeamId);
    if (normalizedDatasetId !== undefined)
      query = query.where('dataset_id', '=', normalizedDatasetId);
    const row = await query.limit(1).executeTakeFirst();
    return row
      ? this.parseNullable(
          { _id: row._id, teamId: row.team_id, datasetId: row.dataset_id },
          DatasetCollectionParseTaskReadSchema
        )
      : null;
  }

  async listActiveTrainingIdsByDataset({
    teamId,
    datasetId,
    tx
  }: { teamId: string; datasetId: string } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica: false });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id'])
      .distinct()
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .where('training_status', '=', 'active')
      .execute();
    return rows.map((r) => normalizeEntityId(r._id));
  }

  async *iterateActiveTrainingIds({
    teamId,
    datasetId,
    collectionIds,
    tx
  }: {
    teamId?: string;
    datasetId?: string;
    collectionIds?: readonly string[];
  } & DbReadOptions = {}): AsyncGenerator<string> {
    const executor = this.readDb({ tx, useReadReplica: false });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const normalizedDatasetId =
      datasetId !== undefined ? this.tryNormalizeId(datasetId) : undefined;
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return;
    }

    if (collectionIds !== undefined) {
      const validIds = toUniqueEntityIds(collectionIds);
      if (validIds.length === 0) return;
      for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        let q = executor
          .selectFrom(DatasetCollectionTableName)
          .select(['_id'])
          .where('delete_time', 'is', null)
          .where('training_status', '=', 'active')
          .where('_id', 'in', chunk);
        if (normalizedTeamId !== undefined) q = q.where('team_id', '=', normalizedTeamId);
        if (normalizedDatasetId !== undefined) q = q.where('dataset_id', '=', normalizedDatasetId);
        const rows = await q.execute();
        for (const row of rows) {
          const parsed = EntityIdSchema.safeParse(row._id);
          if (parsed.success) yield parsed.data;
        }
      }
      return;
    }

    let cursor: string | undefined;
    while (true) {
      let query = executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id'])
        .where('delete_time', 'is', null)
        .where('training_status', '=', 'active')
        .orderBy('_id', 'asc')
        .limit(ACTIVE_TRAINING_BATCH_SIZE);
      if (normalizedTeamId !== undefined) query = query.where('team_id', '=', normalizedTeamId);
      if (normalizedDatasetId !== undefined)
        query = query.where('dataset_id', '=', normalizedDatasetId);
      if (cursor !== undefined) query = query.where('_id', '>', cursor);
      const rows = await query.execute();
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1]!._id;
      for (const row of rows) {
        const parsed = EntityIdSchema.safeParse(row._id);
        if (parsed.success) yield parsed.data;
      }
      if (rows.length < ACTIVE_TRAINING_BATCH_SIZE) break;
    }
  }

  async bumpOrInitializeTraining({
    teamId,
    datasetId,
    collectionId,
    mode,
    tx
  }: Parameters<DatasetCollectionRepository['bumpOrInitializeTraining']>[0]): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedTeamId === null || normalizedDatasetId === null || normalizedColId === null) {
      return false;
    }

    if (mode.kind === 'bump') {
      return writeTx.run(async (activeExecutor) => {
        let query = activeExecutor
          .selectFrom(DatasetCollectionTableName)
          .select(TRAINING_COLUMNS)
          .where('_id', '=', normalizedColId)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('delete_time', 'is', null);
        if (mode.activateParse) {
          query = query.where(
            sql<SqlBool>`(training_parse_run_id IS NULL OR training_parse_status = 'error')`
          );
        } else {
          query = query.where(
            sql<SqlBool>`(training_parse_clear_before_promote IS NULL OR training_parse_clear_before_promote != 1)`
          );
        }
        const existing = await query.forUpdate().limit(1).executeTakeFirst();
        if (!existing) {
          return false;
        }

        const training = buildTrainingObject(existing) ?? {};
        training.revision =
          Number(parseOceanBaseIntegerColumn(existing.training_revision) ?? 0) + 1;
        if (mode.resume) {
          training.status = 'active';
          delete training.pausedAt;
          delete training.runId;
          delete training.runningItems;
        }
        if (mode.activateParse) {
          training.parse = buildActiveParseObject(mode.parsePayload);
          delete training.runId;
          delete training.runningItems;
        }
        await activeExecutor
          .updateTable(DatasetCollectionTableName)
          .set(serializeTrainingColumns(training))
          .where('_id', '=', normalizedColId)
          .limit(1)
          .executeTakeFirst();
        return true;
      });
    }

    const validUsageId = this.normalizeId(EntityIdStringSchema.parse(mode.usageId));
    const parseState = mode.activateParse ? buildActiveParseObject(mode.parsePayload) : undefined;
    const serialized = serializeTrainingColumns({
      status: 'active',
      usageId: validUsageId,
      revision: 1,
      ...(parseState ? { parse: parseState } : {})
    });
    const res = await writeTx.executor
      .updateTable(DatasetCollectionTableName)
      .set(serialized)
      .where('_id', '=', normalizedColId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) > 0n;
  }

  async lockForChunkWrite({
    teamId,
    datasetId,
    collectionId,
    tx
  }: Parameters<DatasetCollectionRepository['lockForChunkWrite']>[0]): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedTeamId === null || normalizedDatasetId === null || normalizedColId === null) {
      return false;
    }

    const now = new Date();
    const bumpedNow = new Date(now.getTime() + 1);
    const res = await executor
      .updateTable(DatasetCollectionTableName)
      .set({
        update_time: sql`IF(update_time = ${now}, ${bumpedNow}, ${now})`
      })
      .where('_id', '=', normalizedColId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .where(
        sql<SqlBool>`(training_parse_clear_before_promote IS NULL OR training_parse_clear_before_promote != 1)`
      )
      .limit(1)
      .executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) > 0n;
  }

  async bulkUpdateTrainingForRebuild({
    teamId,
    datasetId,
    operations,
    tx
  }: {
    teamId: string;
    datasetId: string;
    operations: readonly DatasetCollectionRebuildTrainingOp[];
  } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null || operations.length === 0) {
      return;
    }

    await writeTx.run(async (activeExecutor) => {
      for (const op of operations) {
        const colId = this.tryNormalizeId(op.collectionId);
        if (colId === null) continue;
        if (op.kind === 'bump') {
          if (!op.resumePaused) {
            await activeExecutor
              .updateTable(DatasetCollectionTableName)
              .set({ training_revision: sql`${sql.ref('training_revision')} + 1` })
              .where('_id', '=', colId)
              .where('team_id', '=', normalizedTeamId)
              .where('dataset_id', '=', normalizedDatasetId)
              .where('delete_time', 'is', null)
              .limit(1)
              .executeTakeFirst();
            continue;
          }
          const existing = await activeExecutor
            .selectFrom(DatasetCollectionTableName)
            .select(TRAINING_COLUMNS)
            .where('_id', '=', colId)
            .where('team_id', '=', normalizedTeamId)
            .where('dataset_id', '=', normalizedDatasetId)
            .where('delete_time', 'is', null)
            .forUpdate()
            .limit(1)
            .executeTakeFirst();
          if (!existing) continue;
          const training = buildTrainingObject(existing) ?? {};
          training.status = 'active';
          training.revision =
            Number(parseOceanBaseIntegerColumn(existing.training_revision) ?? 0) + 1;
          delete training.pausedAt;
          delete training.runId;
          delete training.runningItems;
          await activeExecutor
            .updateTable(DatasetCollectionTableName)
            .set(serializeTrainingColumns(training))
            .where('_id', '=', colId)
            .limit(1)
            .executeTakeFirst();
        } else {
          const validUsageId = this.normalizeId(EntityIdStringSchema.parse(op.usageId));
          await activeExecutor
            .updateTable(DatasetCollectionTableName)
            .set(
              serializeTrainingColumns({
                status: 'active',
                revision: op.nextRevision,
                usageId: validUsageId
              })
            )
            .where('_id', '=', colId)
            .where('team_id', '=', normalizedTeamId)
            .where('dataset_id', '=', normalizedDatasetId)
            .where('delete_time', 'is', null)
            .limit(1)
            .executeTakeFirst();
        }
      }
    });
  }

  async touchTrainingRound({
    teamId,
    datasetId,
    collectionId,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedTeamId === null || normalizedDatasetId === null || normalizedColId === null) {
      return false;
    }

    const res = await executor
      .updateTable(DatasetCollectionTableName)
      .set({ training_revision: sql`${sql.ref('training_revision')} + 1` })
      .where('_id', '=', normalizedColId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .where('training_status', 'is not', null)
      .limit(1)
      .executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) > 0n;
  }

  async unsetTrainingIfNoParse({
    teamId,
    datasetId,
    collectionId,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedTeamId === null || normalizedDatasetId === null || normalizedColId === null) {
      return false;
    }

    const res = await executor
      .updateTable(DatasetCollectionTableName)
      .set(serializeTrainingColumns(undefined))
      .where('_id', '=', normalizedColId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .where('training_parse_status', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return (res.numChangedRows ?? 0n) > 0n;
  }

  async revokeActiveTrainingByDatasets({
    teamId,
    datasetIds,
    tx
  }: { teamId: string; datasetIds?: readonly string[] } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return;
    }

    const revokeBatch = async (
      activeExecutor: Kysely<DatasetCollectionDatabase>,
      datasetChunk?: string[]
    ) => {
      let cursor: string | undefined;
      while (true) {
        let query = activeExecutor
          .selectFrom(DatasetCollectionTableName)
          .select(['_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('delete_time', 'is', null)
          .where('training_status', '=', 'active')
          .orderBy('_id', 'asc')
          .limit(ACTIVE_TRAINING_BATCH_SIZE);
        if (datasetChunk !== undefined) {
          query = query.where('dataset_id', 'in', datasetChunk);
        }
        if (cursor !== undefined) {
          query = query.where('_id', '>', cursor);
        }
        const rows = await query.execute();
        if (rows.length === 0) break;
        const batchIds = rows.map((row) => row._id);
        cursor = batchIds[batchIds.length - 1]!;

        // 先更新 training_json 再递增 training_revision，保证 JSON 内 $.revision 与标量列同步为 old + 1。
        let updateQuery = activeExecutor
          .updateTable(DatasetCollectionTableName)
          .set({
            training_run_id: null,
            training_json: sql<
              string | null
            >`IF(training_json IS NULL OR JSON_TYPE(training_json) != 'OBJECT', NULL, JSON_REMOVE(JSON_SET(training_json, '$.revision', COALESCE(training_revision, 0) + 1), '$.runId', '$.runningItems'))`,
            training_revision: sql`COALESCE(training_revision, 0) + 1`
          })
          .where('_id', 'in', batchIds)
          .where('team_id', '=', normalizedTeamId)
          .where('delete_time', 'is', null)
          .where('training_status', '=', 'active');
        if (datasetChunk !== undefined) {
          updateQuery = updateQuery.where('dataset_id', 'in', datasetChunk);
        }
        await updateQuery.executeTakeFirst();
        if (rows.length < ACTIVE_TRAINING_BATCH_SIZE) break;
      }
    };

    await writeTx.run(async (activeExecutor) => {
      if (datasetIds !== undefined) {
        const validDatasetIds = toUniqueEntityIds(datasetIds);
        if (validDatasetIds.length === 0) return;
        for (const chunk of this.chunkBatch(validDatasetIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
          await revokeBatch(activeExecutor, chunk);
        }
        return;
      }
      await revokeBatch(activeExecutor);
    });
  }

  async pauseOwnedTrainingRun({
    teamId,
    collectionId,
    runId,
    status,
    pausedAt,
    tx
  }: {
    teamId: string;
    collectionId: string;
    runId: string;
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedTeamId === null || normalizedColId === null || !runId) {
      return false;
    }

    const validStatus = DatasetCollectionTrainingPausedStatusWriteSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);

    return writeTx.run(async (activeExecutor) => {
      const existing = await activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(TRAINING_COLUMNS)
        .where('_id', '=', normalizedColId)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .where('training_status', '=', 'active')
        .where(
          sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
        )
        .forUpdate()
        .limit(1)
        .executeTakeFirst();
      if (!existing) {
        return false;
      }
      const training = buildTrainingObject(existing) ?? {};
      training.status = validStatus;
      training.pausedAt = validPausedAt;
      training.revision = Number(parseOceanBaseIntegerColumn(existing.training_revision) ?? 0) + 1;
      delete training.runId;
      delete training.runningItems;
      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set(serializeTrainingColumns(training))
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
      return true;
    });
  }

  async pauseTeamActiveParseTrainingRuns({
    teamId,
    status,
    pausedAt,
    tx
  }: {
    teamId: string;
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const validStatus = DatasetCollectionTrainingPausedStatusWriteSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);

    const pausedAtIso = validPausedAt.toISOString();
    return writeTx.run(async (activeExecutor) => {
      let totalModified = 0;
      let cursor: string | undefined;
      while (true) {
        let query = activeExecutor
          .selectFrom(DatasetCollectionTableName)
          .select(['_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('delete_time', 'is', null)
          .where('training_status', '=', 'active')
          .where('training_parse_status', '=', 'active')
          .where('training_parse_run_id', 'is', null)
          .orderBy('_id', 'asc')
          .limit(ACTIVE_TRAINING_BATCH_SIZE);
        if (cursor !== undefined) {
          query = query.where('_id', '>', cursor);
        }
        const rows = await query.execute();
        if (rows.length === 0) break;
        const batchIds = rows.map((row) => row._id);
        cursor = batchIds[batchIds.length - 1]!;

        // 先更新 training_json 再递增 training_revision，保证 JSON 内 $.revision 与标量列同步为 old + 1。
        const res = await activeExecutor
          .updateTable(DatasetCollectionTableName)
          .set({
            training_status: validStatus,
            training_paused_at: validPausedAt,
            training_run_id: null,
            training_json: sql<
              string | null
            >`IF(training_json IS NULL OR JSON_TYPE(training_json) != 'OBJECT', NULL, JSON_REMOVE(JSON_SET(training_json, '$.status', ${validStatus}, '$.pausedAt', ${pausedAtIso}, '$.revision', COALESCE(training_revision, 0) + 1), '$.runId', '$.runningItems'))`,
            training_revision: sql`COALESCE(training_revision, 0) + 1`
          })
          .where('_id', 'in', batchIds)
          .where('team_id', '=', normalizedTeamId)
          .where('delete_time', 'is', null)
          .where('training_status', '=', 'active')
          .where('training_parse_status', '=', 'active')
          .where('training_parse_run_id', 'is', null)
          .executeTakeFirst();
        totalModified += Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
        if (rows.length < ACTIVE_TRAINING_BATCH_SIZE) break;
      }
      return totalModified;
    });
  }

  async listActiveTeamTrainingPage({
    teamId,
    afterId,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    afterId?: string;
    limit: number;
  } & DbReadOptions): Promise<{
    items: Array<{ collectionId: string; datasetId: string }>;
    nextCursor?: string;
  }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAfterId = afterId !== undefined ? this.tryNormalizeId(afterId) : undefined;
    if (normalizedTeamId === null || normalizedAfterId === null) {
      return { items: [] };
    }

    const safeLimit = clampQueryLimit(limit, { defaultLimit: 1000, maxLimit: 5000 });
    let query = executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id', 'dataset_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .where('training_status', '=', 'active')
      .where('training_parse_run_id', 'is', null)
      .orderBy('_id', 'asc')
      .limit(safeLimit + 1);
    if (normalizedAfterId !== undefined) {
      query = query.where('_id', '>', normalizedAfterId);
    }
    const rows = await query.execute();
    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
    const nextCursor = hasMore ? pageRows[pageRows.length - 1]?._id : undefined;
    const items = this.parseList(
      pageRows.map((r) => ({ _id: r._id, datasetId: r.dataset_id })),
      DatasetCollectionIdDatasetReadSchema
    ).map((row) => ({
      collectionId: row._id,
      datasetId: row.datasetId
    }));
    return {
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {})
    };
  }

  async pauseTeamTrainingCollections({
    teamId,
    collectionIds,
    status,
    pausedAt,
    tx
  }: {
    teamId: string;
    collectionIds: readonly string[];
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(collectionIds);
    if (normalizedTeamId === null || validIds.length === 0) {
      return 0;
    }

    const validStatus = DatasetCollectionTrainingPausedStatusWriteSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);

    return writeTx.run(async (activeExecutor) => {
      let modified = 0;
      for (const chunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const rows = await activeExecutor
          .selectFrom(DatasetCollectionTableName)
          .select(['_id', ...TRAINING_COLUMNS])
          .where('team_id', '=', normalizedTeamId)
          .where('_id', 'in', chunk)
          .where('delete_time', 'is', null)
          .where('training_status', '=', 'active')
          .where('training_parse_run_id', 'is', null)
          .forUpdate()
          .execute();
        for (const row of rows) {
          const training = buildTrainingObject(row) ?? {};
          training.status = validStatus;
          training.pausedAt = validPausedAt;
          training.revision = Number(parseOceanBaseIntegerColumn(row.training_revision) ?? 0) + 1;
          delete training.runId;
          delete training.runningItems;
          await activeExecutor
            .updateTable(DatasetCollectionTableName)
            .set(serializeTrainingColumns(training))
            .where('_id', '=', row._id)
            .limit(1)
            .executeTakeFirst();
          modified += 1;
        }
      }
      return modified;
    });
  }

  async distinctPausedTrainingStatuses({
    teamId,
    datasetId,
    collectionId,
    collectionIds,
    statuses,
    tx
  }: {
    teamId: string;
    datasetId?: string;
    collectionId?: string;
    collectionIds?: readonly string[];
    statuses: readonly DatasetCollectionTrainingPausedStatus[];
  } & DbReadOptions): Promise<DatasetCollectionTrainingPausedStatus[]> {
    const executor = this.readDb({ tx, useReadReplica: false });
    if (statuses.length === 0) {
      return [];
    }
    const scope = this.resolvePausedScope({ teamId, datasetId, collectionId, collectionIds });
    if (scope === null) {
      return [];
    }

    const found = new Set<DatasetCollectionTrainingPausedStatus>();
    const runBatch = async (idChunk?: string[]) => {
      let query = executor
        .selectFrom(DatasetCollectionTableName)
        .select(['training_status'])
        .distinct()
        .where('team_id', '=', scope.teamId)
        .where('delete_time', 'is', null)
        .where('training_status', 'in', [...statuses]);
      if (scope.datasetId !== undefined) query = query.where('dataset_id', '=', scope.datasetId);
      if (idChunk !== undefined) query = query.where('_id', 'in', idChunk);
      const rows = await query.execute();
      for (const row of rows) {
        const parsed = DatasetCollectionTrainingPausedStatusWriteSchema.safeParse(
          row.training_status
        );
        if (parsed.success) found.add(parsed.data);
      }
    };

    if (scope.idScope !== undefined) {
      if (scope.idScope.length === 0) return [];
      for (const chunk of this.chunkBatch(scope.idScope, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        await runBatch(chunk);
      }
    } else {
      await runBatch();
    }
    return Array.from(found);
  }

  async *iteratePausedTrainingForResume({
    teamId,
    datasetId,
    collectionId,
    collectionIds,
    statuses,
    tx
  }: {
    teamId: string;
    datasetId?: string;
    collectionId?: string;
    collectionIds?: readonly string[];
    statuses: readonly DatasetCollectionTrainingPausedStatus[];
  } & DbReadOptions): AsyncGenerator<DatasetCollectionPausedTrainingItemDTO> {
    const executor = this.readDb({ tx, useReadReplica: false });
    const scope =
      statuses.length > 0
        ? this.resolvePausedScope({ teamId, datasetId, collectionId, collectionIds })
        : null;
    if (scope === null || statuses.length === 0) {
      return;
    }

    const mapItem = (row: {
      _id: string;
      dataset_id: string;
      training_status: string | null;
      training_paused_at: Date | null;
    }) => ({
      _id: row._id,
      datasetId: row.dataset_id,
      ...(row.training_status !== null
        ? {
            training: {
              status: row.training_status,
              ...(row.training_paused_at !== null ? { pausedAt: row.training_paused_at } : {})
            }
          }
        : {})
    });

    if (scope.idScope !== undefined) {
      if (scope.idScope.length === 0) return;
      for (const chunk of this.chunkBatch(scope.idScope, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        let q = executor
          .selectFrom(DatasetCollectionTableName)
          .select(['_id', 'dataset_id', 'training_status', 'training_paused_at'])
          .where('team_id', '=', scope.teamId)
          .where('delete_time', 'is', null)
          .where('training_status', 'in', [...statuses])
          .where('_id', 'in', chunk);
        if (scope.datasetId !== undefined) q = q.where('dataset_id', '=', scope.datasetId);
        const rows = await q.execute();
        yield* this.parseList(rows.map(mapItem), DatasetCollectionPausedTrainingItemReadSchema);
      }
      return;
    }

    let cursor: string | undefined;
    while (true) {
      let query = executor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'dataset_id', 'training_status', 'training_paused_at'])
        .where('team_id', '=', scope.teamId)
        .where('delete_time', 'is', null)
        .where('training_status', 'in', [...statuses])
        .orderBy('_id', 'asc')
        .limit(ACTIVE_TRAINING_BATCH_SIZE);
      if (scope.datasetId !== undefined) query = query.where('dataset_id', '=', scope.datasetId);
      if (cursor !== undefined) query = query.where('_id', '>', cursor);
      const rows = await query.execute();
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1]!._id;
      yield* this.parseList(rows.map(mapItem), DatasetCollectionPausedTrainingItemReadSchema);
      if (rows.length < ACTIVE_TRAINING_BATCH_SIZE) break;
    }
  }

  async resumePausedTrainingCas({
    teamId,
    datasetId,
    collectionId,
    collectionIds,
    id,
    expectedStatus,
    expectedPausedAt,
    tx
  }: {
    teamId: string;
    datasetId?: string;
    collectionId?: string;
    collectionIds?: readonly string[];
    id: string;
    expectedStatus?: DatasetCollectionTrainingPausedStatus;
    expectedPausedAt?: Date;
  } & DbWriteOptions): Promise<{ parseActive: boolean } | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const idScope = resolveEntityIdScope({
      singleId: collectionId,
      multiIds: collectionIds
    });
    if (idScope === null || (idScope !== undefined && !idScope.includes(normalizedId))) {
      return null;
    }
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId =
      datasetId !== undefined ? this.tryNormalizeId(datasetId) : undefined;
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    return writeTx.run(async (activeExecutor) => {
      let query = activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(TRAINING_COLUMNS)
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null);
      if (normalizedDatasetId !== undefined)
        query = query.where('dataset_id', '=', normalizedDatasetId);
      query =
        expectedStatus !== undefined
          ? query.where('training_status', '=', expectedStatus)
          : query.where('training_status', 'is', null);
      query =
        expectedPausedAt !== undefined
          ? query.where('training_paused_at', '=', expectedPausedAt)
          : query.where('training_paused_at', 'is', null);

      const existing = await query.forUpdate().limit(1).executeTakeFirst();
      if (!existing) {
        return null;
      }

      const training = buildTrainingObject(existing) ?? {};
      training.status = 'active';
      training.revision = Number(parseOceanBaseIntegerColumn(existing.training_revision) ?? 0) + 1;
      delete training.pausedAt;
      delete training.runId;
      delete training.runningItems;
      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set(serializeTrainingColumns(training))
        .where('_id', '=', normalizedId)
        .limit(1)
        .executeTakeFirst();

      return { parseActive: existing.training_parse_status === 'active' };
    });
  }

  async distinctTeamIdsWithPausedTraining({
    statuses,
    tx
  }: { statuses: readonly DatasetCollectionTrainingPausedStatus[] } & DbReadOptions): Promise<
    string[]
  > {
    const executor = this.readDb({ tx, useReadReplica: false });
    if (statuses.length === 0) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetCollectionTableName)
      .select(['team_id'])
      .distinct()
      .where('delete_time', 'is', null)
      .where('training_status', 'in', [...statuses])
      .execute();
    return rows.map((r) => normalizeEntityId(r.team_id));
  }

  async lockTrainingForRetry({
    teamId,
    datasetId,
    collectionId,
    allowPaused,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    allowPaused: boolean;
  } & DbWriteOptions): Promise<DatasetCollectionRetryLockDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedTeamId === null || normalizedDatasetId === null || normalizedColId === null) {
      return null;
    }

    return writeTx.run(async (activeExecutor) => {
      let updateQuery = activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set({ training_revision: sql`${sql.ref('training_revision')} + 1` })
        .where('_id', '=', normalizedColId)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null);
      updateQuery = allowPaused
        ? updateQuery.where('training_status', 'is not', null)
        : updateQuery.where('training_status', '=', 'active');
      const res = await updateQuery.limit(1).executeTakeFirst();
      if ((res.numUpdatedRows ?? 0n) === 0n) {
        return null;
      }
      const row = await activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(['_id', 'auto_indexes', ...TRAINING_COLUMNS])
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
      return row
        ? this.parseNullable(
            {
              _id: row._id,
              training: buildTrainingObject(row),
              autoIndexes: parseOceanBaseTinyIntBoolean(row.auto_indexes)
            },
            DatasetCollectionRetryLockReadSchema
          )
        : null;
    });
  }

  async retryTrainingParse({
    teamId,
    datasetId,
    collectionId,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
  } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedTeamId === null || normalizedDatasetId === null || normalizedColId === null) {
      return;
    }

    await writeTx.run(async (activeExecutor) => {
      const existing = await activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(TRAINING_COLUMNS)
        .where('_id', '=', normalizedColId)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('training_parse_status', '=', 'error')
        .where('training_parse_run_id', 'is', null)
        .forUpdate()
        .limit(1)
        .executeTakeFirst();
      if (!existing) {
        return;
      }
      const training = buildTrainingObject(existing) ?? {};
      const parse = isPlainRecord(training.parse) ? { ...training.parse } : {};
      parse.status = 'active';
      delete parse.errorMsg;
      training.parse = parse;
      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set(serializeTrainingColumns(training))
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
    });
  }

  async cancelTrainingTask({
    teamId,
    datasetId,
    collectionId,
    cancelParse,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    cancelParse: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedTeamId === null || normalizedDatasetId === null || normalizedColId === null) {
      return false;
    }

    return writeTx.run(async (activeExecutor) => {
      let query = activeExecutor
        .selectFrom(DatasetCollectionTableName)
        .select(TRAINING_COLUMNS)
        .where('_id', '=', normalizedColId)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('delete_time', 'is', null)
        .where('training_status', 'is not', null);
      if (cancelParse) {
        query = query
          .where('training_parse_status', 'is not', null)
          .where(sql<SqlBool>`(training_parse_run_id IS NULL OR training_parse_status = 'error')`);
      }
      const existing = await query.forUpdate().limit(1).executeTakeFirst();
      if (!existing) {
        return false;
      }
      const training = buildTrainingObject(existing) ?? {};
      training.revision = Number(parseOceanBaseIntegerColumn(existing.training_revision) ?? 0) + 1;
      delete training.runId;
      delete training.runningItems;
      if (cancelParse) {
        delete training.parse;
      }
      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set(serializeTrainingColumns(training))
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
      return true;
    });
  }

  private mapActivePauseDecision(row: DatasetTrainingPauseSelectedRow): DatasetTrainingPause {
    return this.parseRow(
      {
        status: row.status,
        pausedAt: row.paused_at,
        version: parseOceanBaseIntegerColumn(row.version)
      },
      DatasetTrainingPauseSchema
    );
  }

  private mapPauseState(row: DatasetTrainingPauseSelectedRow): DatasetTrainingPauseState {
    return this.parseRow(
      {
        status: row.status,
        pausedAt: row.paused_at,
        version: parseOceanBaseIntegerColumn(row.version),
        gateVersion: parseOceanBaseIntegerColumn(row.gate_version)
      },
      DatasetTrainingPauseStateSchema
    );
  }

  async bumpOrInitializeTrainingWithPauseGuard({
    teamId,
    datasetId,
    collectionId,
    mode,
    tx
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['bumpOrInitializeTrainingWithPauseGuard']
  >[0]): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedTeamId === null || normalizedDatasetId === null || normalizedColId === null) {
      return false;
    }

    if (mode.kind === 'bump') {
      return writeTx.run(async (activeExecutor, activeTx) => {
        const [existing] = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          limit: 1,
          buildQuery: (db) => {
            let query = db
              .selectFrom(DatasetCollectionTableName)
              .select(TRAINING_COLUMNS)
              .where('_id', '=', normalizedColId)
              .where('team_id', '=', normalizedTeamId)
              .where('dataset_id', '=', normalizedDatasetId)
              .where('delete_time', 'is', null);
            if (mode.activateParse) {
              query = query.where(
                sql<SqlBool>`(training_parse_run_id IS NULL OR training_parse_status = 'error')`
              );
            } else {
              query = query.where(
                sql<SqlBool>`(training_parse_clear_before_promote IS NULL OR training_parse_clear_before_promote != 1)`
              );
            }
            return query;
          }
        });
        if (!existing) {
          return false;
        }

        const training = buildTrainingObject(existing) ?? {};
        if (mode.resume && mode.resumeFrom) {
          const currentPausedAtMs =
            training.pausedAt instanceof Date ? training.pausedAt.getTime() : null;
          const expectedPausedAtMs = mode.resumeFrom.pausedAt?.getTime() ?? null;
          if (
            training.status !== mode.resumeFrom.status ||
            currentPausedAtMs !== expectedPausedAtMs
          ) {
            return false;
          }
        }

        training.revision =
          Number(parseOceanBaseIntegerColumn(existing.training_revision) ?? 0) + 1;
        if (mode.resume) {
          training.status = 'active';
          delete training.pausedAt;
          delete training.runId;
          delete training.runningItems;
        }
        if (mode.activateParse) {
          training.parse = buildActiveParseObject(mode.parsePayload);
          delete training.runId;
          delete training.runningItems;
        }
        await activeExecutor
          .updateTable(DatasetCollectionTableName)
          .set(serializeTrainingColumns(training))
          .where('_id', '=', normalizedColId)
          .limit(1)
          .executeTakeFirst();
        return true;
      });
    }

    const validUsageId = this.normalizeId(EntityIdStringSchema.parse(mode.usageId));
    const parseState = mode.activateParse ? buildActiveParseObject(mode.parsePayload) : undefined;
    const serialized = serializeTrainingColumns({
      status: 'active',
      usageId: validUsageId,
      revision: 1,
      ...(parseState ? { parse: parseState } : {})
    });
    const res = await writeTx.executor
      .updateTable(DatasetCollectionTableName)
      .set(serialized)
      .where('_id', '=', normalizedColId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('delete_time', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return (res.numUpdatedRows ?? 0n) > 0n;
  }

  async revokeActiveTrainingCollections({
    teamId,
    collectionIds,
    tx
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['revokeActiveTrainingCollections']
  >[0]): Promise<number> {
    const executor = this.db(tx);
    if (collectionIds.length > ACTIVE_TRAINING_BATCH_SIZE) {
      throw new RangeError(
        `revokeActiveTrainingCollections exceeds max batch size ${ACTIVE_TRAINING_BATCH_SIZE}, got ${collectionIds.length}`
      );
    }
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(collectionIds);
    if (normalizedTeamId === null || validIds.length === 0) {
      return 0;
    }

    const res = await executor
      .updateTable(DatasetCollectionTableName)
      .set({
        training_run_id: null,
        training_json: sql<
          string | null
        >`IF(training_json IS NULL OR JSON_TYPE(training_json) != 'OBJECT', NULL, JSON_REMOVE(JSON_SET(training_json, '$.revision', COALESCE(training_revision, 0) + 1), '$.runId', '$.runningItems'))`,
        training_revision: sql`COALESCE(training_revision, 0) + 1`
      })
      .where('team_id', '=', normalizedTeamId)
      .where('_id', 'in', validIds)
      .where('delete_time', 'is', null)
      .where('training_status', '=', 'active')
      .where(
        sql<SqlBool>`(training_run_id IS NOT NULL OR JSON_CONTAINS_PATH(training_json, 'one', '$.runningItems'))`
      )
      .executeTakeFirst();
    return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
  }

  async pauseOwnedTrainingRunWithDatasetId({
    teamId,
    collectionId,
    runId,
    status,
    pausedAt,
    tx
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['pauseOwnedTrainingRunWithDatasetId']
  >[0]): Promise<string | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedColId = this.tryNormalizeId(collectionId);
    if (normalizedTeamId === null || normalizedColId === null || !runId) {
      return null;
    }

    const validStatus = DatasetCollectionTrainingPausedStatusWriteSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);

    return writeTx.run(async (activeExecutor, activeTx) => {
      const [existing] = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        limit: 1,
        buildQuery: (db) =>
          db
            .selectFrom(DatasetCollectionTableName)
            .select(['dataset_id', ...TRAINING_COLUMNS])
            .where('_id', '=', normalizedColId)
            .where('team_id', '=', normalizedTeamId)
            .where('delete_time', 'is', null)
            .where('training_status', '=', 'active')
            .where(
              sql<SqlBool>`CAST(${sql.ref('training_run_id')} AS BINARY) = ${sqlOceanBaseBinary(runId)}`
            )
      });
      if (!existing) {
        return null;
      }
      const training = buildTrainingObject(existing) ?? {};
      training.status = validStatus;
      training.pausedAt = validPausedAt;
      training.revision = Number(parseOceanBaseIntegerColumn(existing.training_revision) ?? 0) + 1;
      delete training.runId;
      delete training.runningItems;
      await activeExecutor
        .updateTable(DatasetCollectionTableName)
        .set(serializeTrainingColumns(training))
        .where('_id', '=', normalizedColId)
        .limit(1)
        .executeTakeFirst();
      return normalizeEntityId(existing.dataset_id);
    });
  }

  async listActiveTeamTrainingPageForOrchestration({
    teamId,
    afterId,
    limit,
    datasetIds,
    includeParsing = false,
    tx,
    useReadReplica
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['listActiveTeamTrainingPageForOrchestration']
  >[0]): Promise<{
    items: DatasetCollectionTrainingPageDTO[];
    nextCursor?: string;
  }> {
    const executor = this.readDb({ tx, useReadReplica });
    if (datasetIds !== undefined && datasetIds.length > ACTIVE_TRAINING_BATCH_SIZE) {
      throw new RangeError(
        `listActiveTeamTrainingPageForOrchestration datasetIds exceeds max batch size ${ACTIVE_TRAINING_BATCH_SIZE}, got ${datasetIds.length}`
      );
    }
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAfterId = afterId !== undefined ? this.tryNormalizeId(afterId) : undefined;
    if (normalizedTeamId === null || normalizedAfterId === null) {
      return { items: [] };
    }

    const validDatasetIds = datasetIds !== undefined ? toUniqueEntityIds(datasetIds) : undefined;
    if (validDatasetIds !== undefined && validDatasetIds.length === 0) {
      return { items: [] };
    }

    const safeLimit = clampQueryLimit(limit, { defaultLimit: 500, maxLimit: 5000 });
    let query = executor
      .selectFrom(DatasetCollectionTableName)
      .select(['_id', 'dataset_id', 'training_parse_status', 'training_parse_run_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null)
      .where('training_status', '=', 'active')
      .orderBy('_id', 'asc')
      .limit(safeLimit + 1);
    if (!includeParsing) {
      query = query.where('training_parse_run_id', 'is', null);
    }
    if (validDatasetIds !== undefined) {
      query = query.where('dataset_id', 'in', validDatasetIds);
    }
    if (normalizedAfterId !== undefined) {
      query = query.where('_id', '>', normalizedAfterId);
    }
    const rows = await query.execute();
    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
    const nextCursor = hasMore ? pageRows[pageRows.length - 1]?._id : undefined;
    const parseActiveById = new Map<string, boolean>();
    for (const row of pageRows) {
      parseActiveById.set(
        row._id,
        row.training_parse_run_id === null && row.training_parse_status === 'active'
      );
    }
    const items = this.parseList(
      pageRows.map((r) => ({ _id: r._id, datasetId: r.dataset_id })),
      DatasetCollectionIdDatasetReadSchema
    ).map((row) => ({
      collectionId: row._id,
      datasetId: row.datasetId,
      parseActive: parseActiveById.get(row._id) ?? false
    }));
    return {
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {})
    };
  }

  async pauseTeamTrainingCollectionsForOrchestration({
    teamId,
    collectionIds,
    status,
    pausedAt,
    tx
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['pauseTeamTrainingCollectionsForOrchestration']
  >[0]): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    if (collectionIds.length > ACTIVE_TRAINING_BATCH_SIZE) {
      throw new RangeError(
        `pauseTeamTrainingCollectionsForOrchestration exceeds max batch size ${ACTIVE_TRAINING_BATCH_SIZE}, got ${collectionIds.length}`
      );
    }
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(collectionIds);
    if (normalizedTeamId === null || validIds.length === 0) {
      return 0;
    }

    const validStatus = DatasetCollectionTrainingPausedStatusWriteSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);

    return writeTx.run(async (activeExecutor, activeTx) => {
      const rows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(DatasetCollectionTableName)
            .select(['_id', ...TRAINING_COLUMNS])
            .where('team_id', '=', normalizedTeamId)
            .where('_id', 'in', validIds)
            .where('delete_time', 'is', null)
            .where('training_status', '=', 'active')
            .where('training_parse_run_id', 'is', null)
      });
      let modified = 0;
      for (const row of rows) {
        const training = buildTrainingObject(row) ?? {};
        training.status = validStatus;
        training.pausedAt = validPausedAt;
        training.revision = Number(parseOceanBaseIntegerColumn(row.training_revision) ?? 0) + 1;
        delete training.runId;
        delete training.runningItems;
        await activeExecutor
          .updateTable(DatasetCollectionTableName)
          .set(serializeTrainingColumns(training))
          .where('_id', '=', row._id)
          .limit(1)
          .executeTakeFirst();
        modified += 1;
      }
      return modified;
    });
  }

  async setTeamTrainingPause({
    teamId,
    status,
    pausedAt,
    tx
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['setTeamTrainingPause']
  >[0]): Promise<DatasetTrainingPause | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }
    const validStatus = DatasetCollectionTrainingPausedStatusSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);

    return writeTx.run(async (exec) => {
      try {
        await this.withUniqueConflict(
          () =>
            exec
              .insertInto(DatasetTrainingPauseTableName)
              .values({
                _id: normalizedTeamId,
                team_id: normalizedTeamId,
                status: validStatus,
                paused_at: validPausedAt,
                version: 1,
                gate_version: 0
              })
              .onDuplicateKeyUpdate({
                status: validStatus,
                paused_at: validPausedAt,
                version: sql`\`version\` + 1`
              })
              .executeTakeFirst(),
          { table: DatasetTrainingPauseTableName }
        );
      } catch (error) {
        if (isDbUniqueConflictError(error)) {
          throw new DbTransactionConflictError(
            error,
            `${DatasetTrainingPauseTableName} concurrent training pause upsert conflict`
          );
        }
        throw error;
      }

      const row = await exec
        .selectFrom(DatasetTrainingPauseTableName)
        .select(PAUSE_SELECT_COLUMNS)
        .where('_id', '=', normalizedTeamId)
        .executeTakeFirst();
      if (row === undefined) {
        throw new Error('Failed to read dataset training pause decision after upsert');
      }
      return this.mapActivePauseDecision(row);
    });
  }

  async clearTrainingPause({
    teamId,
    status,
    pausedAt,
    version,
    tx
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['clearTrainingPause']
  >[0]): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }
    const validStatus = DatasetCollectionTrainingPausedStatusSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);
    const validVersion = DatasetTrainingPauseVersionSchema.parse(version);

    const res = await executor
      .updateTable(DatasetTrainingPauseTableName)
      .set({ status: null, paused_at: null })
      .where('_id', '=', normalizedTeamId)
      .where('status', '=', validStatus)
      .where('paused_at', '=', validPausedAt)
      .where('version', '=', validVersion)
      .executeTakeFirst();
    return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n) === 1;
  }

  async touchTeamTrainingPause({
    teamId,
    status,
    pausedAt,
    version,
    tx
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['touchTeamTrainingPause']
  >[0]): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }
    const validStatus = DatasetCollectionTrainingPausedStatusSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);
    const validVersion = DatasetTrainingPauseVersionSchema.parse(version);

    const res = await executor
      .updateTable(DatasetTrainingPauseTableName)
      .set({ gate_version: sql`\`gate_version\` + 1` })
      .where('_id', '=', normalizedTeamId)
      .where('status', '=', validStatus)
      .where('paused_at', '=', validPausedAt)
      .where('version', '=', validVersion)
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async touchTeamTrainingPauseVersion({
    teamId,
    version,
    tx
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['touchTeamTrainingPauseVersion']
  >[0]): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }
    const validVersion = DatasetTrainingPauseVersionSchema.parse(version);

    const res = await executor
      .updateTable(DatasetTrainingPauseTableName)
      .set({ gate_version: sql`\`gate_version\` + 1` })
      .where('_id', '=', normalizedTeamId)
      .where('version', '=', validVersion)
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async findTeamTrainingPause({
    teamId,
    tx
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['findTeamTrainingPause']
  >[0]): Promise<DatasetTrainingPause | undefined> {
    const executor = this.readDb({ tx });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return undefined;
    }
    const row = await executor
      .selectFrom(DatasetTrainingPauseTableName)
      .select(PAUSE_SELECT_COLUMNS)
      .where('_id', '=', normalizedTeamId)
      .where('status', 'in', DatasetCollectionTrainingPausedStatusSchema.options)
      .executeTakeFirst();
    return row !== undefined ? this.mapActivePauseDecision(row) : undefined;
  }

  async findTeamTrainingPauseState({
    teamId,
    tx
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['findTeamTrainingPauseState']
  >[0]): Promise<DatasetTrainingPauseState | undefined> {
    const executor = this.readDb({ tx });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return undefined;
    }
    const row = await executor
      .selectFrom(DatasetTrainingPauseTableName)
      .select(PAUSE_SELECT_COLUMNS)
      .where('_id', '=', normalizedTeamId)
      .executeTakeFirst();
    return row !== undefined ? this.mapPauseState(row) : undefined;
  }

  async *iterateTrainingPauseTeamIds(options?: Pick<DbReadOptions, 'tx'>): AsyncGenerator<string> {
    const executor = this.readDb(options);
    let cursor: { status: string; teamId: string } | undefined;
    const pausedStatuses = [...DatasetCollectionTrainingPausedStatusSchema.options];

    for (;;) {
      let query = executor
        .selectFrom(DatasetTrainingPauseTableName)
        .select(['status', 'team_id'])
        .where('status', 'in', pausedStatuses);
      if (cursor !== undefined) {
        const current = cursor;
        const statusParam = sqlOceanBaseUtf8Bin(current.status);
        const teamIdParam = sqlOceanBaseUtf8Bin(current.teamId);
        query = query.where((eb) =>
          eb.or([
            eb('status', '>', statusParam),
            eb.and([eb('status', '=', statusParam), eb('team_id', '>', teamIdParam)])
          ])
        );
      }
      const rows = await query
        .orderBy('status', 'asc')
        .orderBy('team_id', 'asc')
        .limit(PAUSE_TEAM_SCAN_BATCH_SIZE)
        .execute();
      if (rows.length === 0) {
        break;
      }
      const validRows = this.parseList(
        rows.map((row) => ({ _id: row.team_id, teamId: row.team_id })),
        DatasetTrainingPauseTeamRowSchema
      );
      for (const row of validRows) {
        yield row.teamId;
      }
      // 游标始终基于原始末行推进，避免异常行被 parseList 跳过后造成跨页死循环或漏扫。
      const tail = rows[rows.length - 1];
      if (rows.length < PAUSE_TEAM_SCAN_BATCH_SIZE || tail === undefined || tail.status === null) {
        break;
      }
      cursor = { status: tail.status, teamId: tail.team_id };
    }
  }

  async lockTrainingGate({
    teamId,
    tx
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['lockTrainingGate']
  >[0]): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }

    return writeTx.run(async (exec, activeTx) => {
      const [existing] = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        limit: 1,
        buildQuery: (db) =>
          db
            .selectFrom(DatasetTrainingPauseTableName)
            .select(['_id', 'status'])
            .where('_id', '=', normalizedTeamId)
      });
      if (existing !== undefined) {
        if (existing.status !== null) {
          return false;
        }
        const res = await exec
          .updateTable(DatasetTrainingPauseTableName)
          .set({ gate_version: sql`\`gate_version\` + 1` })
          .where('_id', '=', normalizedTeamId)
          .where('status', 'is', null)
          .executeTakeFirst();
        return Number(res.numUpdatedRows ?? 0n) === 1;
      }

      try {
        await this.withUniqueConflict(
          () =>
            exec
              .insertInto(DatasetTrainingPauseTableName)
              .values({
                _id: normalizedTeamId,
                team_id: normalizedTeamId,
                status: null,
                paused_at: null,
                version: 0,
                gate_version: 1
              })
              .executeTakeFirst(),
          { table: DatasetTrainingPauseTableName }
        );
        return true;
      } catch (error) {
        if (isDbUniqueConflictError(error)) {
          throw new DbTransactionConflictError(
            error,
            `${DatasetTrainingPauseTableName} concurrent training gate upsert conflict`
          );
        }
        throw error;
      }
    });
  }

  async deleteTrainingPauseByTeam({
    teamId,
    tx
  }: Parameters<
    DatasetCollectionTrainingOrchestrationOperations['deleteTrainingPauseByTeam']
  >[0]): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }
    const res = await executor
      .deleteFrom(DatasetTrainingPauseTableName)
      .where('_id', '=', normalizedTeamId)
      .executeTakeFirst();
    return Number(res.numDeletedRows ?? 0n);
  }
}
