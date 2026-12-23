import {
  sql,
  type ExpressionBuilder,
  type InsertObject,
  type Kysely,
  type RawBuilder,
  type SqlBool,
  type UpdateObject
} from 'kysely';
import z from 'zod';
import {
  createEntityId,
  EntityIdSchema,
  EntityIdStringSchema,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum
} from '@fastgpt/global/core/dataset/data/constants';
import {
  datasetDataDocumentTrainingStatuses,
  datasetDataDocumentWorkStatuses,
  datasetDataRebuildFailedStatuses,
  datasetDataRebuildIndexProcessingStatuses,
  datasetDataRebuildSynonymProcessingStatuses,
  datasetDataSystemIndexTypes,
  datasetDataTrainingStatuses,
  isDatasetDataSynonymRebuild
} from '@fastgpt/global/core/dataset/data/utils';
import { DbConfigurationError, DbError, DbRecordCorruptedError } from '../../../errors';
import {
  chunkOceanBaseByParamBudget,
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  isOceanBasePlainObject,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  parseOceanBaseTinyIntBoolean,
  parseOceanBaseUtf8Binary,
  sqlCaseInsensitiveContains,
  sqlIndexedBinaryEq,
  sqlOceanBaseJson,
  sqlOceanBaseNullableJson,
  sqlOceanBaseNullableUtf8Bin,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import {
  clampQueryLimit,
  clampQueryOffset,
  dedupeNonEmptyStrings,
  omitUndefinedFields,
  PersistedDateSchema,
  resolveEntityIdScope
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  CreateDatasetDataWriteSchema,
  DatasetDataArchiveImageReadSchema,
  DatasetDataBackupExportRowReadSchema,
  DatasetDataCollectionExportRowReadSchema,
  DatasetDataDeletionReadSchema,
  DatasetDataDraftIndexWriteSchema,
  DatasetDataEditableTrainingItemReadSchema,
  DatasetDataEnhancementStateReadSchema,
  DatasetDataHistoryWriteSchema,
  DatasetDataIndexItemWriteSchema,
  DatasetDataListItemReadSchema,
  DatasetDataQuoteDetailReadSchema,
  DatasetDataQuoteItemReadSchema,
  DatasetDataReadSchema,
  DatasetDataRebuildSnapshotReadSchema,
  DatasetDataRecallItemReadSchema,
  DatasetDataScopeRefReadSchema,
  DatasetDataSynonymSnapshotReadSchema,
  DatasetDataTrainingWorkItemReadSchema,
  type CreateDatasetDataWriteInput,
  type DatasetDataArchiveImageDTO,
  type DatasetDataBackupExportRowDTO,
  type DatasetDataBackupExportSchemaDTO,
  type DatasetDataCollectionCountDTO,
  type DatasetDataCollectionDetailCounts,
  type DatasetDataCollectionExportRowDTO,
  type DatasetDataCollectionTrainingStatusCounts,
  type DatasetDataDatasetCountDTO,
  type DatasetDataDraftIndexWriteInput,
  type DatasetDataDTO,
  type DatasetDataEditableTrainingItemDTO,
  type DatasetDataEditSnapshotDTO,
  type DatasetDataEnhancementStateDTO,
  type DatasetDataHistoryWriteInput,
  type DatasetDataIndexItemWriteInput,
  type DatasetDataListItemDTO,
  type DatasetDataQuoteDetailDTO,
  type DatasetDataQuoteItemDTO,
  type DatasetDataRebuildBatchClaim,
  type DatasetDataRebuildSnapshotDTO,
  type DatasetDataRecallItemDTO,
  type DatasetDataRepository,
  type DatasetDataScopeRefDTO,
  type DatasetDataSynonymSnapshotDTO,
  type DatasetDataTrainingWorkItemDTO
} from '../repo.type';
import {
  DatasetDataIndexTableName,
  DATASET_DATA_INDEXES_STATE,
  DatasetDataTableName,
  type DatasetDataDatabase,
  type DatasetDataIndexSelectableRow,
  type DatasetDataSelectableRow
} from './table';

const DEFAULT_ARCHIVE_BATCH_SIZE = 500;
const DEFAULT_EXPORT_BATCH_SIZE = 1000;
const DEFAULT_COLLECTION_EXPORT_LIMIT = 50_000;
const DEFAULT_BACKUP_EXPORT_LIMIT = 50_000;
const DEFAULT_QUOTE_LIMIT = 20;
const MAX_QUOTE_LIMIT = 100;
const DEFAULT_LIST_PAGE_LIMIT = 10;
const MAX_LIST_PAGE_LIMIT = 30;
const DEFAULT_TRAINING_PAGE_SIZE = 128;
const MAX_TRAINING_PAGE_SIZE = 1000;
const DEFAULT_DELETION_BATCH_SIZE = 500;
const VECTOR_TARGETS_BATCH_SIZE = 200;

const VALID_VECTOR_ID_RE = /^\S+$/;

const SYSTEM_INDEX_TYPE_LIST = [...datasetDataSystemIndexTypes];
const SYSTEM_INDEX_TYPE_SET = new Set<string>(SYSTEM_INDEX_TYPE_LIST);
const RUNNABLE_STATUSES_WITH_SYNONYM = [...datasetDataDocumentWorkStatuses];
const RUNNABLE_STATUSES_WITHOUT_SYNONYM = datasetDataDocumentWorkStatuses.filter(
  (status) => !isDatasetDataSynonymRebuild(status)
);
const REBUILD_PROCESSING_STATUSES = [
  ...datasetDataRebuildIndexProcessingStatuses,
  ...datasetDataRebuildSynonymProcessingStatuses
];
const REBUILD_FAILED_STATUSES = [...datasetDataRebuildFailedStatuses];
const ALL_TRAINING_STATUSES = [...datasetDataTrainingStatuses];
const DOCUMENT_WORK_STATUSES = [...datasetDataDocumentWorkStatuses];
const DOCUMENT_TRAINING_STATUSES = [...datasetDataDocumentTrainingStatuses];
const TRAINING_TASK_STATUSES = [
  ...datasetDataDocumentWorkStatuses,
  ...datasetDataRebuildFailedStatuses
];

const PARENT_FULL_COLUMNS = [
  `${DatasetDataTableName}._id`,
  `${DatasetDataTableName}.team_id`,
  `${DatasetDataTableName}.tmb_id`,
  `${DatasetDataTableName}.dataset_id`,
  `${DatasetDataTableName}.collection_id`,
  `${DatasetDataTableName}.q`,
  `${DatasetDataTableName}.a`,
  `${DatasetDataTableName}.image_id`,
  `${DatasetDataTableName}.image_desc_map`,
  `${DatasetDataTableName}.metadata`,
  `${DatasetDataTableName}.history`,
  `${DatasetDataTableName}.oldest_history_time`,
  `${DatasetDataTableName}.draft_indexes`,
  `${DatasetDataTableName}.create_time`,
  `${DatasetDataTableName}.update_time`,
  `${DatasetDataTableName}.update_time_is_null`,
  `${DatasetDataTableName}.chunk_index`,
  `${DatasetDataTableName}.index_status`,
  `${DatasetDataTableName}.index_status_is_null`,
  `${DatasetDataTableName}.index_error`,
  `${DatasetDataTableName}.index_error_msg`,
  `${DatasetDataTableName}.training_index_size`,
  `${DatasetDataTableName}.synonym_version`,
  `${DatasetDataTableName}.synonym_rebuilding_version`
] as const;

const PARENT_RECALL_COLUMNS = [
  'd._id',
  'd.dataset_id',
  'd.collection_id',
  'd.update_time',
  'd.update_time_is_null',
  'd.q',
  'd.synonym_version',
  'd.team_id',
  'd.a',
  'd.image_id',
  'd.image_desc_map',
  'd.chunk_index',
  'd.metadata'
] as const;

const PARENT_QUOTE_DETAIL_COLUMNS = ['_id', 'collection_id', 'q', 'a', 'image_id'] as const;

const PARENT_QUOTE_ITEM_COLUMNS = [
  '_id',
  'team_id',
  'dataset_id',
  'q',
  'a',
  'image_id',
  'history',
  'update_time',
  'update_time_is_null',
  'chunk_index'
] as const;

const PARENT_LIST_ITEM_COLUMNS = [
  '_id',
  'dataset_id',
  'collection_id',
  'create_time',
  'q',
  'a',
  'chunk_index',
  'image_id',
  'index_status',
  'index_status_is_null',
  'index_error',
  'index_error_msg'
] as const;

const PARENT_SYNONYM_SNAPSHOT_COLUMNS = [
  '_id',
  'team_id',
  'dataset_id',
  'synonym_version',
  'q',
  'a',
  'image_desc_map',
  'update_time',
  'update_time_is_null'
] as const;

const PARENT_ARCHIVE_IMAGE_COLUMNS = ['_id', 'collection_id', 'chunk_index', 'image_id'] as const;

const PARENT_SCOPE_REF_COLUMNS = ['_id', 'team_id', 'dataset_id', 'collection_id'] as const;

const RebuildPageRowSchema = z.object({
  _id: EntityIdSchema,
  collectionId: EntityIdSchema
});

const PARENT_TRAINING_WORK_COLUMNS = [
  '_id',
  'tmb_id',
  'q',
  'a',
  'image_id',
  'image_desc_map',
  'draft_indexes',
  'index_status',
  'index_status_is_null',
  'training_index_size'
] as const;

const PARENT_ENHANCEMENT_STATE_COLUMNS = [
  '_id',
  'index_status',
  'index_status_is_null',
  'index_error',
  'draft_indexes'
] as const;

const PARENT_REBUILD_SNAPSHOT_COLUMNS = [
  `${DatasetDataTableName}._id`,
  `${DatasetDataTableName}.team_id`,
  `${DatasetDataTableName}.dataset_id`,
  `${DatasetDataTableName}.collection_id`,
  `${DatasetDataTableName}.update_time`,
  `${DatasetDataTableName}.update_time_is_null`,
  `${DatasetDataTableName}.synonym_version`
] as const;

const PARENT_EDITABLE_TRAINING_COLUMNS = [
  `${DatasetDataTableName}._id`,
  `${DatasetDataTableName}.q`,
  `${DatasetDataTableName}.a`,
  `${DatasetDataTableName}.image_id`
] as const;

const CHILD_SELECT_COLUMNS = [
  `${DatasetDataIndexTableName}.dataset_data_id`,
  `${DatasetDataIndexTableName}.seq`,
  `${DatasetDataIndexTableName}.index_type`,
  `${DatasetDataIndexTableName}.vector_id`,
  `${DatasetDataIndexTableName}.index_text`
] as const;

const CHILD_VECTOR_SELECT_COLUMNS = [
  `${DatasetDataIndexTableName}.dataset_data_id`,
  `${DatasetDataIndexTableName}.seq`,
  `${DatasetDataIndexTableName}.vector_id`
] as const;

const LOCK_PARENT_COLUMNS = [
  '_id',
  'team_id',
  'dataset_id',
  'collection_id',
  'update_time',
  'update_time_is_null',
  'indexes_state',
  'index_status',
  'index_error'
] as const;

type ChildItemRow = {
  dataset_data_id: string | null;
  seq: number | null;
  index_type: string | null;
  vector_id: Buffer | string | null;
  index_text: string | null;
};

type ChildVectorRow = {
  dataset_data_id: string | null;
  seq: number | null;
  vector_id: Buffer | string | null;
};

type JoinedIndexEntry = {
  type: string;
  dataId: string;
  text: string;
};

/* ===== Aggregation Output Schemas ===== */

const DatasetDataDatasetCountAggRowSchema = z.object({
  datasetId: EntityIdSchema,
  total: z.number()
});

const DatasetDataCollectionCountAggRowSchema = z.object({
  collectionId: EntityIdSchema,
  count: z.number()
});

const GroupIdAggRowSchema = z.object({
  _id: EntityIdSchema
});

const TrainingStatusCountFieldsSchema = z.object({
  rebuildIndexActiveCount: z.number(),
  rebuildIndexFailedCount: z.number(),
  rebuildSynonymActiveCount: z.number(),
  rebuildSynonymFailedCount: z.number(),
  imageParseActiveCount: z.number(),
  imageParseErrorCount: z.number(),
  imageActiveCount: z.number(),
  imageErrorCount: z.number(),
  autoActiveCount: z.number(),
  autoErrorCount: z.number(),
  indexActiveCount: z.number(),
  indexErrorCount: z.number()
});

const CollectionTrainingStatusAggRowSchema = TrainingStatusCountFieldsSchema.extend({
  collectionId: EntityIdSchema
});

const CollectionDetailCountsAggRowSchema = TrainingStatusCountFieldsSchema.extend({
  count: z.number(),
  trainedCount: z.number(),
  rebuildIndexRunningCount: z.number(),
  rebuildSynonymRunningCount: z.number()
});

/* ===== Pure Mapping & Predicate Helpers ===== */

const exactStatusInSql = (colRef: string, statuses: readonly string[]) => {
  if (statuses.length === 0) {
    return sql<SqlBool>`1 = 0`;
  }
  const branches = statuses.map((status) => sqlIndexedBinaryEq(colRef, status));
  return sql<SqlBool>`(${sql.join(branches, sql` OR `)})`;
};

const notErrorSql = (colRef: string) =>
  sql<SqlBool>`(${sql.ref(colRef)} IS NULL OR ${sql.ref(colRef)} <> 1)`;

const decodeUpdateTime = (
  updateTime: Date | null,
  updateTimeIsNull: number
): Date | null | undefined => {
  if (updateTime !== null) return updateTime;
  return updateTimeIsNull === 1 ? null : undefined;
};

const decodeIndexStatus = (
  indexStatus: string | null,
  indexStatusIsNull: number
): string | null | undefined => {
  if (indexStatus !== null) return indexStatus;
  return indexStatusIsNull === 1 ? null : undefined;
};

const decodeOptionalJson = (value: unknown): unknown =>
  value === null || value === undefined ? undefined : parseOceanBaseJsonColumn(value);

const computeOldestHistoryTime = (
  history?: readonly DatasetDataHistoryWriteInput[]
): Date | null => {
  if (!history || history.length === 0) return null;
  let oldest: Date | null = null;
  for (const entry of history) {
    const dt = entry.updateTime;
    if (dt instanceof Date && !Number.isNaN(dt.getTime())) {
      if (oldest === null || dt.getTime() < oldest.getTime()) {
        oldest = dt;
      }
    }
  }
  return oldest;
};

const readVectorIdsFromEntries = (
  entries: readonly JoinedIndexEntry[],
  systemOnly = false
): string[] => {
  const result: string[] = [];
  for (const entry of entries) {
    if (!VALID_VECTOR_ID_RE.test(entry.dataId)) continue;
    if (systemOnly && !SYSTEM_INDEX_TYPE_SET.has(entry.type)) continue;
    result.push(entry.dataId);
  }
  return result;
};

const areStringArraysEqual = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
};

const areIndexesEqual = (
  existing: readonly Pick<
    DatasetDataIndexSelectableRow,
    'index_type' | 'vector_id' | 'index_text'
  >[],
  next: readonly { type: string; dataId: string; text: string }[]
): boolean => {
  if (existing.length !== next.length) return false;
  for (let i = 0; i < existing.length; i += 1) {
    const a = existing[i]!;
    const b = next[i]!;
    if (
      a.index_type !== b.type ||
      parseOceanBaseUtf8Binary(a.vector_id) !== b.dataId ||
      a.index_text !== b.text
    ) {
      return false;
    }
  }
  return true;
};

const matchesExpectedUpdateTime = (
  actualUpdateTime: Date | null,
  expectedUpdateTime: Date | null
): boolean => {
  if (expectedUpdateTime === null) {
    return actualUpdateTime === null;
  }
  return (
    actualUpdateTime instanceof Date && actualUpdateTime.getTime() === expectedUpdateTime.getTime()
  );
};

const mapFullParentRow = (row: DatasetDataSelectableRow, indexes: JoinedIndexEntry[]) => ({
  _id: row._id,
  teamId: row.team_id,
  tmbId: row.tmb_id,
  datasetId: row.dataset_id,
  collectionId: row.collection_id,
  q: row.q,
  a: row.a,
  imageId: row.image_id,
  imageDescMap: decodeOptionalJson(row.image_desc_map),
  metadata: decodeOptionalJson(row.metadata),
  history: decodeOptionalJson(row.history),
  indexes,
  draftIndexes: decodeOptionalJson(row.draft_indexes),
  createTime: row.create_time ?? undefined,
  updateTime: decodeUpdateTime(row.update_time, row.update_time_is_null),
  chunkIndex: row.chunk_index,
  indexStatus: decodeIndexStatus(row.index_status, row.index_status_is_null),
  indexError: parseOceanBaseTinyIntBoolean(row.index_error),
  indexErrorMsg: row.index_error_msg,
  trainingIndexSize: row.training_index_size,
  synonymVersion: row.synonym_version,
  synonymRebuildingVersion: row.synonym_rebuilding_version
});

const groupParentAndChildren = <TParent extends { _id: string }>(
  rows: readonly (TParent & ChildItemRow)[]
): Array<{ parent: TParent; indexes: JoinedIndexEntry[] }> => {
  const groups: Array<{ parent: TParent; indexes: JoinedIndexEntry[] }> = [];
  const byId = new Map<string, { parent: TParent; indexes: JoinedIndexEntry[] }>();
  for (const row of rows) {
    let entry = byId.get(row._id);
    if (entry === undefined) {
      entry = { parent: row, indexes: [] };
      byId.set(row._id, entry);
      groups.push(entry);
    }
    if (row.dataset_data_id !== null && row.vector_id !== null && row.index_text !== null) {
      entry.indexes.push({
        type: row.index_type ?? 'custom',
        dataId: parseOceanBaseUtf8Binary(row.vector_id),
        text: row.index_text
      });
    }
  }
  return groups;
};

const groupParentAndVectorIds = <TParent extends { _id: string }>(
  rows: readonly (TParent & ChildVectorRow)[]
): Array<{ parent: TParent; vectorIds: string[] }> => {
  const groups: Array<{ parent: TParent; vectorIds: string[] }> = [];
  const byId = new Map<string, { parent: TParent; vectorIds: string[] }>();
  for (const row of rows) {
    let entry = byId.get(row._id);
    if (entry === undefined) {
      entry = { parent: row, vectorIds: [] };
      byId.set(row._id, entry);
      groups.push(entry);
    }
    if (row.dataset_data_id !== null && row.vector_id !== null) {
      const vectorId = parseOceanBaseUtf8Binary(row.vector_id);
      if (VALID_VECTOR_ID_RE.test(vectorId)) {
        entry.vectorIds.push(vectorId);
      }
    }
  }
  return groups;
};

const runnableStatusList = (synonymEnabled: boolean): readonly string[] =>
  synonymEnabled ? RUNNABLE_STATUSES_WITH_SYNONYM : RUNNABLE_STATUSES_WITHOUT_SYNONYM;

const buildRebuildableSql = (synonymVersion?: number): ReturnType<typeof sql<SqlBool>> => {
  const rebuildableStatus = sql<SqlBool>`(
    ${exactStatusInSql('index_status', [DatasetDataIndexStatusEnum.indexed, ...REBUILD_FAILED_STATUSES])}
    OR (${sql.ref('index_status')} IS NULL AND ${sql.ref('index_status_is_null')} = 0)
    OR (${exactStatusInSql('index_status', REBUILD_PROCESSING_STATUSES)} AND ${sql.ref('index_error')} = 1)
  )`;
  if (synonymVersion === undefined) {
    return rebuildableStatus;
  }
  return sql<SqlBool>`(${rebuildableStatus} AND (${sql.ref('synonym_version')} IS NULL OR ${sql.ref('synonym_version')} <> ${synonymVersion}))`;
};

const buildTrainingStatusCountExpressions = () => {
  const rebuildExpr = (statuses: readonly string[], failedStatus: string) => ({
    active: sql<
      string | number
    >`SUM(CASE WHEN ${exactStatusInSql('index_status', statuses)} AND ${notErrorSql('index_error')} THEN 1 ELSE 0 END)`,
    failed: sql<
      string | number
    >`SUM(CASE WHEN ${sqlIndexedBinaryEq('index_status', failedStatus)} OR (${exactStatusInSql('index_status', statuses)} AND ${sql.ref('index_error')} = 1) THEN 1 ELSE 0 END)`
  });

  const stageExpr = (stage: string, failed: boolean) =>
    failed
      ? sql<
          string | number
        >`SUM(CASE WHEN ${sqlIndexedBinaryEq('index_status', stage)} AND ${sql.ref('index_error')} = 1 THEN 1 ELSE 0 END)`
      : sql<
          string | number
        >`SUM(CASE WHEN ${sqlIndexedBinaryEq('index_status', stage)} AND ${notErrorSql('index_error')} THEN 1 ELSE 0 END)`;

  const modelRebuild = rebuildExpr(
    datasetDataRebuildIndexProcessingStatuses,
    DatasetDataIndexStatusEnum.rebuildIndexFailed
  );
  const synonymRebuild = rebuildExpr(
    datasetDataRebuildSynonymProcessingStatuses,
    DatasetDataIndexStatusEnum.rebuildSynonymFailed
  );

  return [
    modelRebuild.active.as('rebuildIndexActiveCount'),
    modelRebuild.failed.as('rebuildIndexFailedCount'),
    synonymRebuild.active.as('rebuildSynonymActiveCount'),
    synonymRebuild.failed.as('rebuildSynonymFailedCount'),
    stageExpr(DatasetDataIndexStageEnum.imageParse, false).as('imageParseActiveCount'),
    stageExpr(DatasetDataIndexStageEnum.imageParse, true).as('imageParseErrorCount'),
    stageExpr(DatasetDataIndexStageEnum.image, false).as('imageActiveCount'),
    stageExpr(DatasetDataIndexStageEnum.image, true).as('imageErrorCount'),
    stageExpr(DatasetDataIndexStageEnum.auto, false).as('autoActiveCount'),
    stageExpr(DatasetDataIndexStageEnum.auto, true).as('autoErrorCount'),
    stageExpr(DatasetDataIndexStageEnum.index, false).as('indexActiveCount'),
    stageExpr(DatasetDataIndexStageEnum.index, true).as('indexErrorCount')
  ] as const;
};

type TrainingStatusCountColumns = {
  rebuildIndexActiveCount?: string | number;
  rebuildIndexFailedCount?: string | number;
  rebuildSynonymActiveCount?: string | number;
  rebuildSynonymFailedCount?: string | number;
  imageParseActiveCount?: string | number;
  imageParseErrorCount?: string | number;
  imageActiveCount?: string | number;
  imageErrorCount?: string | number;
  autoActiveCount?: string | number;
  autoErrorCount?: string | number;
  indexActiveCount?: string | number;
  indexErrorCount?: string | number;
};

const toNumericTrainingStatusCounts = (row: TrainingStatusCountColumns) => ({
  rebuildIndexActiveCount: Number(row.rebuildIndexActiveCount ?? 0),
  rebuildIndexFailedCount: Number(row.rebuildIndexFailedCount ?? 0),
  rebuildSynonymActiveCount: Number(row.rebuildSynonymActiveCount ?? 0),
  rebuildSynonymFailedCount: Number(row.rebuildSynonymFailedCount ?? 0),
  imageParseActiveCount: Number(row.imageParseActiveCount ?? 0),
  imageParseErrorCount: Number(row.imageParseErrorCount ?? 0),
  imageActiveCount: Number(row.imageActiveCount ?? 0),
  imageErrorCount: Number(row.imageErrorCount ?? 0),
  autoActiveCount: Number(row.autoActiveCount ?? 0),
  autoErrorCount: Number(row.autoErrorCount ?? 0),
  indexActiveCount: Number(row.indexActiveCount ?? 0),
  indexErrorCount: Number(row.indexErrorCount ?? 0)
});

/** DatasetData 仓储的 OceanBase（4.3+ / SeekDB MySQL 兼容模式）Kysely 实现（主表 + `dataset_data_indexes` ER 子表）。 */
export class OceanBaseDatasetDataRepository
  extends OceanBaseRepositoryBase<
    DatasetDataDatabase,
    typeof DatasetDataTableName,
    typeof DatasetDataReadSchema
  >
  implements DatasetDataRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: DatasetDataTableName,
      readSchema: DatasetDataReadSchema,
      runtime
    });
  }

  private buildChildRows({
    parentId,
    teamId,
    datasetId,
    collectionId,
    indexes
  }: {
    parentId: string;
    teamId: string;
    datasetId: string;
    collectionId: string;
    indexes: readonly { type?: string; dataId: string; text: string }[];
  }): InsertObject<DatasetDataDatabase, typeof DatasetDataIndexTableName>[] {
    return indexes.map((item, seq) => ({
      dataset_data_id: parentId,
      seq,
      team_id: teamId,
      dataset_id: datasetId,
      collection_id: collectionId,
      index_type: item.type ?? 'custom',
      vector_id: Buffer.from(item.dataId, 'utf8'),
      index_text: sqlOceanBaseUtf8Bin(item.text)
    }));
  }

  private async lockParentAndIndexes(
    executor: Kysely<DatasetDataDatabase>,
    id: string
  ): Promise<{
    parent: Pick<DatasetDataSelectableRow, (typeof LOCK_PARENT_COLUMNS)[number]>;
    indexes: DatasetDataIndexSelectableRow[];
  } | null> {
    const parent = await executor
      .selectFrom(DatasetDataTableName)
      .select(LOCK_PARENT_COLUMNS)
      .where('_id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (parent === undefined) {
      return null;
    }
    const indexes = await executor
      .selectFrom(DatasetDataIndexTableName)
      .select([
        'dataset_data_id',
        'seq',
        'team_id',
        'dataset_id',
        'collection_id',
        'index_type',
        'vector_id',
        'index_text'
      ])
      .where('dataset_data_id', '=', id)
      .orderBy('seq', 'asc')
      .execute();
    return { parent, indexes };
  }

  private async replaceChildIndexes({
    executor,
    activeTx,
    parentId,
    teamId,
    datasetId,
    collectionId,
    existing,
    next
  }: {
    executor: Kysely<DatasetDataDatabase>;
    activeTx: DbSession;
    parentId: string;
    teamId: string;
    datasetId: string;
    collectionId: string;
    existing: readonly DatasetDataIndexSelectableRow[];
    next: readonly { type: string; dataId: string; text: string }[];
  }): Promise<boolean> {
    if (areIndexesEqual(existing, next)) {
      return false;
    }
    if (existing.length > 0) {
      await executor
        .deleteFrom(DatasetDataIndexTableName)
        .where('dataset_data_id', '=', parentId)
        .execute();
    }
    if (next.length > 0) {
      await this.insertChunked({
        table: DatasetDataIndexTableName,
        rows: this.buildChildRows({ parentId, teamId, datasetId, collectionId, indexes: next }),
        tx: activeTx
      });
    }
    return true;
  }

  private checkIndexSnapshotMatches(
    indexes: readonly DatasetDataIndexSelectableRow[],
    expectedVectorIds: readonly string[],
    systemOnly = false
  ): boolean {
    const current = indexes.flatMap((row) => {
      const vectorId = parseOceanBaseUtf8Binary(row.vector_id);
      if (!VALID_VECTOR_ID_RE.test(vectorId)) return [];
      if (systemOnly && !SYSTEM_INDEX_TYPE_SET.has(row.index_type)) return [];
      return [vectorId];
    });
    return areStringArraysEqual(current, expectedVectorIds);
  }

  private async findFullByIdJoined(
    executor: Kysely<DatasetDataDatabase>,
    id: string,
    extraFilter?: {
      statuses?: readonly string[];
      scope?: { teamId: string; datasetId: string; collectionId: string };
    }
  ): Promise<{
    parent: DatasetDataSelectableRow;
    indexes: JoinedIndexEntry[];
  } | null> {
    let query = executor
      .selectFrom(DatasetDataTableName)
      .leftJoin(
        DatasetDataIndexTableName,
        `${DatasetDataIndexTableName}.dataset_data_id`,
        `${DatasetDataTableName}._id`
      )
      .select([...PARENT_FULL_COLUMNS, ...CHILD_SELECT_COLUMNS])
      .where(`${DatasetDataTableName}._id`, '=', id);
    if (extraFilter?.statuses !== undefined) {
      query = query.where(
        exactStatusInSql(`${DatasetDataTableName}.index_status`, extraFilter.statuses)
      );
    }
    if (extraFilter?.scope !== undefined) {
      query = query
        .where(`${DatasetDataTableName}.team_id`, '=', extraFilter.scope.teamId)
        .where(`${DatasetDataTableName}.dataset_id`, '=', extraFilter.scope.datasetId)
        .where(`${DatasetDataTableName}.collection_id`, '=', extraFilter.scope.collectionId);
    }
    const rows = (await query
      .orderBy(`${DatasetDataIndexTableName}.seq`, 'asc')
      .execute()) as Array<DatasetDataSelectableRow & ChildItemRow>;
    return groupParentAndChildren(rows)[0] ?? null;
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<DatasetDataDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return null;

    const group = await this.findFullByIdJoined(executor, normalizedId);
    return group !== null ? this.parseRow(mapFullParentRow(group.parent, group.indexes)) : null;
  }

  /** 同一次 LEFT JOIN 快照读取编辑容错 DTO 和物理向量引用，杜绝父子撕裂。 */
  async findEditSnapshotById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<DatasetDataEditSnapshotDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return null;

    const group = await this.findFullByIdJoined(executor, normalizedId);
    if (group === null) return null;
    return {
      ...this.parseRow(mapFullParentRow(group.parent, group.indexes)),
      vectorIds: readVectorIdsFromEntries(group.indexes),
      systemVectorIds: readVectorIdsFromEntries(group.indexes, true)
    };
  }

  async findQuoteDetailById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<DatasetDataQuoteDetailDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return null;

    const row = await executor
      .selectFrom(DatasetDataTableName)
      .select(PARENT_QUOTE_DETAIL_COLUMNS)
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();
    if (row === undefined) return null;
    return this.parseRow(
      {
        _id: row._id,
        collectionId: row.collection_id,
        q: row.q,
        a: row.a,
        imageId: row.image_id
      },
      DatasetDataQuoteDetailReadSchema
    );
  }

  async findRebuildSnapshotById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<DatasetDataRebuildSnapshotDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return null;

    const rows = (await executor
      .selectFrom(DatasetDataTableName)
      .leftJoin(
        DatasetDataIndexTableName,
        `${DatasetDataIndexTableName}.dataset_data_id`,
        `${DatasetDataTableName}._id`
      )
      .select([...PARENT_REBUILD_SNAPSHOT_COLUMNS, ...CHILD_SELECT_COLUMNS])
      .where(`${DatasetDataTableName}._id`, '=', normalizedId)
      .orderBy(`${DatasetDataIndexTableName}.seq`, 'asc')
      .execute()) as Array<
      Pick<
        DatasetDataSelectableRow,
        | '_id'
        | 'team_id'
        | 'dataset_id'
        | 'collection_id'
        | 'update_time'
        | 'update_time_is_null'
        | 'synonym_version'
      > &
        ChildItemRow
    >;
    const group = groupParentAndChildren(rows)[0];
    if (group === undefined) return null;
    return {
      ...this.parseRow(
        {
          _id: group.parent._id,
          teamId: group.parent.team_id,
          datasetId: group.parent.dataset_id,
          collectionId: group.parent.collection_id,
          updateTime: decodeUpdateTime(group.parent.update_time, group.parent.update_time_is_null),
          indexes: group.indexes,
          synonymVersion: group.parent.synonym_version
        },
        DatasetDataRebuildSnapshotReadSchema
      ),
      vectorIds: readVectorIdsFromEntries(group.indexes)
    };
  }

  async findRecallItemsByVectorIds({
    teamId,
    datasetIds,
    collectionIds,
    vectorIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetIds: readonly string[];
    collectionIds: readonly string[];
    vectorIds: readonly string[];
  } & DbReadOptions): Promise<DatasetDataRecallItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueDatasetIds = toUniqueEntityIds(datasetIds);
    const uniqueCollectionIds = toUniqueEntityIds(collectionIds);
    const uniqueVectorIds = dedupeNonEmptyStrings(vectorIds);

    if (
      normalizedTeamId === null ||
      uniqueDatasetIds.length === 0 ||
      uniqueCollectionIds.length === 0 ||
      uniqueVectorIds.length === 0
    ) {
      return [];
    }

    const seenDocIds = new Set<string>();
    const results: DatasetDataRecallItemDTO[] = [];

    for (const dsChunk of this.chunkBatch(uniqueDatasetIds, 200)) {
      for (const colChunk of this.chunkBatch(uniqueCollectionIds, 200)) {
        const vecBudget = Math.max(
          1,
          Math.min(
            DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
            DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 1 - dsChunk.length - colChunk.length
          )
        );
        for (const vecChunk of this.chunkBatch(uniqueVectorIds, vecBudget)) {
          const rows = (await executor
            .selectFrom((eb) =>
              eb
                .selectFrom(DatasetDataIndexTableName)
                .select('dataset_data_id')
                .distinct()
                .where('team_id', '=', normalizedTeamId)
                .where('dataset_id', 'in', dsChunk)
                .where('collection_id', 'in', colChunk)
                .where(
                  'vector_id',
                  'in',
                  vecChunk.map((id) => Buffer.from(id, 'utf8'))
                )
                .as('m')
            )
            .innerJoin(`${DatasetDataTableName} as d`, 'd._id', 'm.dataset_data_id')
            .leftJoin(
              DatasetDataIndexTableName,
              `${DatasetDataIndexTableName}.dataset_data_id`,
              'd._id'
            )
            .select([...PARENT_RECALL_COLUMNS, ...CHILD_SELECT_COLUMNS])
            .orderBy('d._id', 'asc')
            .orderBy(`${DatasetDataIndexTableName}.seq`, 'asc')
            .execute()) as Array<
            Pick<
              DatasetDataSelectableRow,
              | '_id'
              | 'dataset_id'
              | 'collection_id'
              | 'update_time'
              | 'update_time_is_null'
              | 'q'
              | 'synonym_version'
              | 'team_id'
              | 'a'
              | 'image_id'
              | 'image_desc_map'
              | 'chunk_index'
              | 'metadata'
            > &
              ChildItemRow
          >;

          for (const group of groupParentAndChildren(rows)) {
            if (seenDocIds.has(group.parent._id)) continue;
            seenDocIds.add(group.parent._id);
            const parsed = this.parseList(
              [
                {
                  _id: group.parent._id,
                  datasetId: group.parent.dataset_id,
                  collectionId: group.parent.collection_id,
                  updateTime: decodeUpdateTime(
                    group.parent.update_time,
                    group.parent.update_time_is_null
                  ),
                  q: group.parent.q,
                  synonymVersion: group.parent.synonym_version,
                  teamId: group.parent.team_id,
                  a: group.parent.a,
                  imageId: group.parent.image_id,
                  imageDescMap: decodeOptionalJson(group.parent.image_desc_map),
                  chunkIndex: group.parent.chunk_index,
                  indexes: group.indexes,
                  metadata: decodeOptionalJson(group.parent.metadata)
                }
              ],
              DatasetDataRecallItemReadSchema
            );
            if (parsed[0] !== undefined) {
              results.push(parsed[0]);
            }
          }
        }
      }
    }

    return results;
  }

  async findQuoteItemsByIds({
    ids,
    collectionIds,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    collectionIds: readonly string[];
  } & DbReadOptions): Promise<DatasetDataQuoteItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    const uniqueCollectionIds = toUniqueEntityIds(collectionIds);
    if (uniqueIds.length === 0 || uniqueCollectionIds.length === 0) {
      return [];
    }

    const seen = new Set<string>();
    const results: DatasetDataQuoteItemDTO[] = [];
    for (const colChunk of this.chunkBatch(
      uniqueCollectionIds,
      DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
    )) {
      const idBudget = Math.max(
        1,
        Math.min(
          DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
          DEFAULT_OCEANBASE_MAX_BIND_PARAMS - colChunk.length
        )
      );
      for (const idChunk of this.chunkBatch(uniqueIds, idBudget)) {
        const rows = await executor
          .selectFrom(DatasetDataTableName)
          .select(PARENT_QUOTE_ITEM_COLUMNS)
          .where('_id', 'in', idChunk)
          .where('collection_id', 'in', colChunk)
          .execute();
        for (const row of rows) {
          if (seen.has(row._id)) continue;
          seen.add(row._id);
          const parsed = this.parseList(
            [
              {
                _id: row._id,
                teamId: row.team_id,
                datasetId: row.dataset_id,
                q: row.q,
                a: row.a,
                imageId: row.image_id,
                history: decodeOptionalJson(row.history),
                updateTime: decodeUpdateTime(row.update_time, row.update_time_is_null),
                chunkIndex: row.chunk_index
              }
            ],
            DatasetDataQuoteItemReadSchema
          );
          if (parsed[0] !== undefined) {
            results.push(parsed[0]);
          }
        }
      }
    }
    return results;
  }

  async findQuoteCenterById({
    teamId,
    datasetId,
    collectionId,
    id,
    beforeChatTime,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    beforeChatTime: Date;
  } & DbReadOptions): Promise<DatasetDataQuoteItemDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    const normalizedId = this.tryNormalizeId(id);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null ||
      normalizedId === null
    ) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetDataTableName)
      .select(PARENT_QUOTE_ITEM_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where('_id', '=', normalizedId)
      .where((eb) =>
        eb.or([
          eb('update_time', '<', beforeChatTime),
          eb('oldest_history_time', '<', beforeChatTime)
        ])
      )
      .limit(1)
      .executeTakeFirst();
    if (row === undefined) return null;
    return this.parseRow(
      {
        _id: row._id,
        teamId: row.team_id,
        datasetId: row.dataset_id,
        q: row.q,
        a: row.a,
        imageId: row.image_id,
        history: decodeOptionalJson(row.history),
        updateTime: decodeUpdateTime(row.update_time, row.update_time_is_null),
        chunkIndex: row.chunk_index
      },
      DatasetDataQuoteItemReadSchema
    );
  }

  async listInitialQuotes({
    teamId,
    datasetId,
    collectionId,
    beforeChatTime,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    beforeChatTime: Date;
    limit: number;
  } & DbReadOptions): Promise<DatasetDataQuoteItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_QUOTE_LIMIT,
      maxLimit: MAX_QUOTE_LIMIT
    });
    const rows = await executor
      .selectFrom(DatasetDataTableName)
      .select(PARENT_QUOTE_ITEM_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where((eb) =>
        eb.or([
          eb('update_time', '<', beforeChatTime),
          eb('oldest_history_time', '<', beforeChatTime)
        ])
      )
      .orderBy('chunk_index', 'asc')
      .orderBy('_id', 'asc')
      .limit(safeLimit)
      .execute();
    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        teamId: row.team_id,
        datasetId: row.dataset_id,
        q: row.q,
        a: row.a,
        imageId: row.image_id,
        history: decodeOptionalJson(row.history),
        updateTime: decodeUpdateTime(row.update_time, row.update_time_is_null),
        chunkIndex: row.chunk_index
      })),
      DatasetDataQuoteItemReadSchema
    );
  }

  async listAdjacentQuotes({
    teamId,
    datasetId,
    collectionId,
    direction,
    cursorId,
    cursorChunkIndex,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    direction: 'prev' | 'next';
    cursorId: string;
    cursorChunkIndex: number;
    limit: number;
  } & DbReadOptions): Promise<DatasetDataQuoteItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    const normalizedCursorId = this.tryNormalizeId(cursorId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null ||
      normalizedCursorId === null
    ) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_QUOTE_LIMIT,
      maxLimit: MAX_QUOTE_LIMIT
    });
    const isPrev = direction === 'prev';
    const cmpOp = isPrev ? '<' : '>';
    const orderDir = isPrev ? 'desc' : 'asc';

    const rows = await executor
      .selectFrom(DatasetDataTableName)
      .select(PARENT_QUOTE_ITEM_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where((eb) =>
        eb.or([
          eb('chunk_index', cmpOp, cursorChunkIndex),
          eb.and([eb('chunk_index', '=', cursorChunkIndex), eb('_id', cmpOp, normalizedCursorId)])
        ])
      )
      .orderBy('chunk_index', orderDir)
      .orderBy('_id', orderDir)
      .limit(safeLimit)
      .execute();

    const parsed = this.parseList(
      rows.map((row) => ({
        _id: row._id,
        teamId: row.team_id,
        datasetId: row.dataset_id,
        q: row.q,
        a: row.a,
        imageId: row.image_id,
        history: decodeOptionalJson(row.history),
        updateTime: decodeUpdateTime(row.update_time, row.update_time_is_null),
        chunkIndex: row.chunk_index
      })),
      DatasetDataQuoteItemReadSchema
    );
    return isPrev ? parsed.reverse() : parsed;
  }

  async listPage({
    teamId,
    datasetId,
    collectionId,
    searchText,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    searchText?: string;
    offset?: number;
    limit?: number;
  } & DbReadOptions): Promise<{ total: number; list: DatasetDataListItemDTO[] }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_LIST_PAGE_LIMIT,
      maxLimit: MAX_LIST_PAGE_LIMIT
    });
    const trimmed = searchText?.trim();
    const searchKeyword = trimmed ? searchText! : undefined;

    const buildWhere = (
      eb: ExpressionBuilder<DatasetDataDatabase, typeof DatasetDataTableName>
    ) => {
      const conditions = [
        eb('team_id', '=', normalizedTeamId),
        eb('dataset_id', '=', normalizedDatasetId),
        eb('collection_id', '=', normalizedCollectionId)
      ];
      if (searchKeyword !== undefined) {
        conditions.push(
          eb.or([
            sqlCaseInsensitiveContains('q', searchKeyword),
            sqlCaseInsensitiveContains('a', searchKeyword)
          ])
        );
      }
      return eb.and(conditions);
    };

    const countRow = await executor
      .selectFrom(DatasetDataTableName)
      .select((eb) => eb.fn.countAll<string | number>().as('cnt'))
      .where(buildWhere)
      .executeTakeFirst();
    const total = Number(countRow?.cnt ?? 0);
    if (total === 0) {
      return { total: 0, list: [] };
    }

    const rows = (await executor
      .selectFrom(DatasetDataTableName)
      .select(PARENT_LIST_ITEM_COLUMNS)
      .where(buildWhere)
      .orderBy('chunk_index', 'asc')
      .orderBy('_id', 'desc')
      .offset(safeOffset)
      .limit(safeLimit)
      .execute()) as Array<
      Pick<
        DatasetDataSelectableRow,
        | '_id'
        | 'dataset_id'
        | 'collection_id'
        | 'create_time'
        | 'q'
        | 'a'
        | 'chunk_index'
        | 'image_id'
        | 'index_status'
        | 'index_status_is_null'
        | 'index_error'
        | 'index_error_msg'
      >
    >;

    return {
      total,
      list: this.parseList(
        rows.map((row) => ({
          _id: row._id,
          datasetId: row.dataset_id,
          collectionId: row.collection_id,
          createTime: row.create_time ?? undefined,
          q: row.q,
          a: row.a,
          chunkIndex: row.chunk_index,
          imageId: row.image_id,
          indexStatus: decodeIndexStatus(row.index_status, row.index_status_is_null),
          indexError: parseOceanBaseTinyIntBoolean(row.index_error),
          indexErrorMsg: row.index_error_msg
        })),
        DatasetDataListItemReadSchema
      )
    };
  }

  async findSynonymSnapshotsByIds({
    teamId,
    datasetIds,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetIds: readonly string[];
    ids: readonly string[];
  } & DbReadOptions): Promise<DatasetDataSynonymSnapshotDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueDatasetIds = toUniqueEntityIds(datasetIds);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueDatasetIds.length === 0 || uniqueIds.length === 0) {
      return [];
    }

    const seen = new Set<string>();
    const results: DatasetDataSynonymSnapshotDTO[] = [];
    for (const dsChunk of this.chunkBatch(uniqueDatasetIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const idBudget = Math.max(
        1,
        Math.min(
          DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
          DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 1 - dsChunk.length
        )
      );
      for (const idChunk of this.chunkBatch(uniqueIds, idBudget)) {
        const rows = await executor
          .selectFrom(DatasetDataTableName)
          .select(PARENT_SYNONYM_SNAPSHOT_COLUMNS)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', 'in', dsChunk)
          .where('_id', 'in', idChunk)
          .execute();
        for (const row of rows) {
          if (seen.has(row._id)) continue;
          seen.add(row._id);
          const parsed = this.parseList(
            [
              {
                _id: row._id,
                teamId: row.team_id,
                datasetId: row.dataset_id,
                synonymVersion: row.synonym_version,
                q: row.q,
                a: row.a,
                imageDescMap: decodeOptionalJson(row.image_desc_map),
                updateTime: decodeUpdateTime(row.update_time, row.update_time_is_null)
              }
            ],
            DatasetDataSynonymSnapshotReadSchema
          );
          if (parsed[0] !== undefined) {
            results.push(parsed[0]);
          }
        }
      }
    }
    return results;
  }

  async *iterateArchiveImageFilesByCollectionIds({
    teamId,
    datasetId,
    collectionIds,
    batchSize = DEFAULT_ARCHIVE_BATCH_SIZE,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
    batchSize?: number;
  } & DbReadOptions): AsyncGenerator<DatasetDataArchiveImageDTO> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const uniqueCollectionIds = toUniqueEntityIds(collectionIds).sort(compareOceanBaseUtf8);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      uniqueCollectionIds.length === 0
    ) {
      return;
    }

    const safeBatchSize = clampQueryLimit(batchSize, {
      defaultLimit: DEFAULT_ARCHIVE_BATCH_SIZE,
      maxLimit: 2000
    });

    for (const colChunk of this.chunkBatch(
      uniqueCollectionIds,
      DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
    )) {
      let cursor: { collectionId: string; chunkIndex: number | null; id: string } | undefined;
      while (true) {
        let query = executor
          .selectFrom(DatasetDataTableName)
          .select(PARENT_ARCHIVE_IMAGE_COLUMNS)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('collection_id', 'in', colChunk)
          .where('image_id', 'is not', null)
          .where(sql<SqlBool>`OCTET_LENGTH(${sql.ref('image_id')}) > 0`);

        if (cursor !== undefined) {
          const cur = cursor;
          query = query.where((eb) =>
            cur.chunkIndex === null
              ? eb.or([
                  eb('collection_id', '>', cur.collectionId),
                  eb.and([
                    eb('collection_id', '=', cur.collectionId),
                    eb.or([
                      eb.and([eb('chunk_index', 'is', null), eb('_id', '>', cur.id)]),
                      eb('chunk_index', 'is not', null)
                    ])
                  ])
                ])
              : eb.or([
                  eb('collection_id', '>', cur.collectionId),
                  eb.and([
                    eb('collection_id', '=', cur.collectionId),
                    eb.or([
                      eb('chunk_index', '>', cur.chunkIndex),
                      eb.and([eb('chunk_index', '=', cur.chunkIndex), eb('_id', '>', cur.id)])
                    ])
                  ])
                ])
          );
        }

        const rows = await query
          .orderBy('collection_id', 'asc')
          .orderBy('chunk_index', 'asc')
          .orderBy('_id', 'asc')
          .limit(safeBatchSize)
          .execute();
        if (rows.length === 0) break;

        for (const row of rows) {
          if (typeof row.image_id !== 'string' || !row.image_id) continue;
          const parsed = this.parseList(
            [{ _id: row._id, collectionId: row.collection_id, imageId: row.image_id }],
            DatasetDataArchiveImageReadSchema
          );
          if (parsed[0] !== undefined) {
            yield parsed[0];
          }
        }

        if (rows.length < safeBatchSize) break;
        const last = rows[rows.length - 1]!;
        cursor = {
          collectionId: last.collection_id,
          chunkIndex: last.chunk_index,
          id: last._id
        };
      }
    }
  }

  async listUpdateTimeScopes({
    start,
    end,
    tx,
    useReadReplica
  }: { start: Date; end: Date } & DbReadOptions): Promise<DatasetDataScopeRefDTO[]> {
    // 须先执行会话与方言校验，避免非法入参掩盖混库事务错误。
    const executor = this.readDb({ tx, useReadReplica });
    const safeStart = PersistedDateSchema.parse(start);
    const safeEnd = PersistedDateSchema.parse(end);
    const rows = await executor
      .selectFrom(DatasetDataTableName)
      .select(PARENT_SCOPE_REF_COLUMNS)
      .where('update_time', '>=', safeStart)
      .where('update_time', '<=', safeEnd)
      .execute();
    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        teamId: row.team_id,
        datasetId: row.dataset_id,
        collectionId: row.collection_id
      })),
      DatasetDataScopeRefReadSchema
    );
  }

  async *iterateCollectionExportRows({
    teamId,
    datasetId,
    collectionId,
    beforeUpdateTime,
    limit = DEFAULT_COLLECTION_EXPORT_LIMIT,
    batchSize = DEFAULT_EXPORT_BATCH_SIZE,
    signal,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    beforeUpdateTime?: Date;
    limit?: number;
    batchSize?: number;
    signal?: AbortSignal;
  } & DbReadOptions): AsyncGenerator<DatasetDataCollectionExportRowDTO> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return;
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_COLLECTION_EXPORT_LIMIT,
      maxLimit: DEFAULT_COLLECTION_EXPORT_LIMIT
    });
    const safeBatchSize = clampQueryLimit(batchSize, {
      defaultLimit: DEFAULT_EXPORT_BATCH_SIZE,
      maxLimit: 5000
    });

    signal?.throwIfAborted();
    let yielded = 0;
    let cursor: { chunkIndex: number | null; id: string } | undefined;

    while (yielded < safeLimit) {
      signal?.throwIfAborted();
      const pageLimit = Math.min(safeBatchSize, safeLimit - yielded);
      let query = executor
        .selectFrom(DatasetDataTableName)
        .select(['_id', 'chunk_index', 'q', 'a'])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('collection_id', '=', normalizedCollectionId);

      if (beforeUpdateTime !== undefined) {
        query = query.where((eb) =>
          eb.or([
            eb('update_time', '<', beforeUpdateTime),
            eb('oldest_history_time', '<', beforeUpdateTime)
          ])
        );
      }
      if (cursor !== undefined) {
        const cur = cursor;
        query = query.where((eb) =>
          cur.chunkIndex === null
            ? eb.or([
                eb.and([eb('chunk_index', 'is', null), eb('_id', '>', cur.id)]),
                eb('chunk_index', 'is not', null)
              ])
            : eb.or([
                eb('chunk_index', '>', cur.chunkIndex),
                eb.and([eb('chunk_index', '=', cur.chunkIndex), eb('_id', '>', cur.id)])
              ])
        );
      }

      const rows = await query
        .orderBy('chunk_index', 'asc')
        .orderBy('_id', 'asc')
        .limit(pageLimit)
        .execute();
      if (rows.length === 0) break;

      for (const row of rows) {
        signal?.throwIfAborted();
        yield DatasetDataCollectionExportRowReadSchema.parse({
          q: typeof row.q === 'string' ? row.q : undefined,
          a: typeof row.a === 'string' ? row.a : undefined
        });
        yielded += 1;
      }

      if (rows.length < pageLimit) break;
      const last = rows[rows.length - 1]!;
      cursor = { chunkIndex: last.chunk_index, id: last._id };
    }
  }

  private resolveBackupCollectionFilter(
    collectionIds?: readonly string[],
    excludedCollectionIds?: readonly string[]
  ): {
    empty: boolean;
    includedIds?: string[];
    inlineExcludedIds?: string[];
    scanExcludedSet?: Set<string>;
  } {
    const excludedList =
      excludedCollectionIds && excludedCollectionIds.length > 0
        ? toUniqueEntityIds(excludedCollectionIds)
        : [];
    const excludedSet = new Set(excludedList);

    if (collectionIds !== undefined) {
      const normalized = toUniqueEntityIds(collectionIds).filter((id) => !excludedSet.has(id));
      return normalized.length === 0 ? { empty: true } : { empty: false, includedIds: normalized };
    }

    if (excludedList.length === 0) {
      return { empty: false };
    }
    if (excludedList.length <= DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
      return { empty: false, inlineExcludedIds: excludedList };
    }
    return { empty: false, scanExcludedSet: excludedSet };
  }

  async getBackupExportSchema({
    teamId,
    datasetId,
    collectionIds,
    excludedCollectionIds,
    maxRows = DEFAULT_BACKUP_EXPORT_LIMIT,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds?: readonly string[];
    excludedCollectionIds?: readonly string[];
    maxRows?: number;
  } & DbReadOptions): Promise<DatasetDataBackupExportSchemaDTO> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return { maxIndexCount: 0, hasMetadata: false };
    }

    const filterSpec = this.resolveBackupCollectionFilter(collectionIds, excludedCollectionIds);
    if (filterSpec.empty) {
      return { maxIndexCount: 0, hasMetadata: false };
    }
    const safeMaxRows = clampQueryLimit(maxRows, {
      defaultLimit: DEFAULT_BACKUP_EXPORT_LIMIT,
      maxLimit: DEFAULT_BACKUP_EXPORT_LIMIT
    });

    const aggregateIds = async (targetIds: readonly string[]) => {
      let maxIndexCount = 0;
      let hasMetadata = false;
      for (const idChunk of this.chunkBatch(targetIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const res = await sql<{
          max_index_count: string | number;
          has_metadata: string | number;
        }>`SELECT
          COALESCE(MAX(t.index_count), 0) AS max_index_count,
          COALESCE(MAX(t.has_metadata), 0) AS has_metadata
        FROM (
          SELECT
            (SELECT COUNT(*) FROM ${sql.table(DatasetDataIndexTableName)} ddi
             WHERE ddi.dataset_data_id = d._id
               AND ddi.index_type NOT IN (${sql.join(SYSTEM_INDEX_TYPE_LIST.map((t) => sql.val(t)))})) AS index_count,
            CASE WHEN d.metadata IS NOT NULL AND JSON_TYPE(d.metadata) = 'OBJECT' THEN 1 ELSE 0 END AS has_metadata
          FROM ${sql.table(DatasetDataTableName)} d
          WHERE d._id IN (${sql.join(idChunk.map((id) => sql.val(id)))})
        ) t`.execute(executor);
        const row = res.rows[0];
        if (row !== undefined) {
          maxIndexCount = Math.max(maxIndexCount, Number(row.max_index_count ?? 0));
          if (Number(row.has_metadata ?? 0) === 1) {
            hasMetadata = true;
          }
        }
      }
      return { maxIndexCount, hasMetadata };
    };

    // 多集合或大排除集统一先按 _id ASC 有界收集目标行 ID，保证 LIMIT safeMaxRows 与 SQL 参数预算双重精确。
    if (
      filterSpec.scanExcludedSet !== undefined ||
      (filterSpec.includedIds !== undefined &&
        filterSpec.includedIds.length > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)
    ) {
      const targetIds: string[] = [];
      let cursorId: string | undefined;
      const includedSet =
        filterSpec.includedIds !== undefined ? new Set(filterSpec.includedIds) : undefined;
      while (targetIds.length < safeMaxRows) {
        let query = executor
          .selectFrom(DatasetDataTableName)
          .select(['_id', 'collection_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId);
        if (cursorId !== undefined) {
          query = query.where('_id', '>', cursorId);
        }
        const page = await query.orderBy('_id', 'asc').limit(1000).execute();
        if (page.length === 0) break;
        for (const row of page) {
          if (includedSet !== undefined && !includedSet.has(row.collection_id)) continue;
          if (filterSpec.scanExcludedSet?.has(row.collection_id)) continue;
          targetIds.push(row._id);
          if (targetIds.length >= safeMaxRows) break;
        }
        if (page.length < 1000) break;
        cursorId = page[page.length - 1]!._id;
      }
      return targetIds.length === 0
        ? { maxIndexCount: 0, hasMetadata: false }
        : aggregateIds(targetIds);
    }

    const whereClauses: ReturnType<typeof sql<SqlBool>>[] = [
      sql<SqlBool>`d.team_id = ${normalizedTeamId}`,
      sql<SqlBool>`d.dataset_id = ${normalizedDatasetId}`
    ];
    if (filterSpec.includedIds !== undefined) {
      whereClauses.push(
        sql<SqlBool>`d.collection_id IN (${sql.join(filterSpec.includedIds.map((id) => sql.val(id)))})`
      );
    }
    if (filterSpec.inlineExcludedIds !== undefined) {
      whereClauses.push(
        sql<SqlBool>`d.collection_id NOT IN (${sql.join(filterSpec.inlineExcludedIds.map((id) => sql.val(id)))})`
      );
    }

    const res = await sql<{
      max_index_count: string | number;
      has_metadata: string | number;
    }>`SELECT
      COALESCE(MAX(t.index_count), 0) AS max_index_count,
      COALESCE(MAX(t.has_metadata), 0) AS has_metadata
    FROM (
      SELECT
        (SELECT COUNT(*) FROM ${sql.table(DatasetDataIndexTableName)} ddi
         WHERE ddi.dataset_data_id = d._id
           AND ddi.index_type NOT IN (${sql.join(SYSTEM_INDEX_TYPE_LIST.map((t) => sql.val(t)))})) AS index_count,
        CASE WHEN d.metadata IS NOT NULL AND JSON_TYPE(d.metadata) = 'OBJECT' THEN 1 ELSE 0 END AS has_metadata
      FROM ${sql.table(DatasetDataTableName)} d
      WHERE ${sql.join(whereClauses, sql` AND `)}
      ORDER BY d._id ASC
      LIMIT ${safeMaxRows}
    ) t`.execute(executor);
    const row = res.rows[0];
    return {
      maxIndexCount: Number(row?.max_index_count ?? 0),
      hasMetadata: Number(row?.has_metadata ?? 0) === 1
    };
  }

  async *iterateBackupExportRows({
    teamId,
    datasetId,
    collectionIds,
    excludedCollectionIds,
    maxRows = DEFAULT_BACKUP_EXPORT_LIMIT,
    signal,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds?: readonly string[];
    excludedCollectionIds?: readonly string[];
    maxRows?: number;
    signal?: AbortSignal;
  } & DbReadOptions): AsyncGenerator<DatasetDataBackupExportRowDTO> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return;
    }

    const filterSpec = this.resolveBackupCollectionFilter(collectionIds, excludedCollectionIds);
    if (filterSpec.empty) {
      return;
    }
    const safeMaxRows = clampQueryLimit(maxRows, {
      defaultLimit: DEFAULT_BACKUP_EXPORT_LIMIT,
      maxLimit: DEFAULT_BACKUP_EXPORT_LIMIT
    });
    const includedSet =
      filterSpec.includedIds !== undefined &&
      filterSpec.includedIds.length > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
        ? new Set(filterSpec.includedIds)
        : undefined;
    const inlineIncludedIds =
      filterSpec.includedIds !== undefined &&
      filterSpec.includedIds.length <= DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
        ? filterSpec.includedIds
        : undefined;

    signal?.throwIfAborted();
    let yielded = 0;
    let cursorId: string | undefined;
    const batchLimit = 500;

    while (yielded < safeMaxRows) {
      signal?.throwIfAborted();
      const needScanFilter = includedSet !== undefined || filterSpec.scanExcludedSet !== undefined;
      const pageLimit = needScanFilter ? batchLimit : Math.min(batchLimit, safeMaxRows - yielded);

      const joinedRows = (await executor
        .selectFrom((eb) => {
          let sub = eb
            .selectFrom(DatasetDataTableName)
            .select(['_id', 'team_id', 'dataset_id', 'collection_id', 'q', 'a', 'metadata'])
            .where('team_id', '=', normalizedTeamId)
            .where('dataset_id', '=', normalizedDatasetId);
          if (inlineIncludedIds !== undefined) {
            sub = sub.where('collection_id', 'in', inlineIncludedIds);
          }
          if (filterSpec.inlineExcludedIds !== undefined) {
            sub = sub.where('collection_id', 'not in', filterSpec.inlineExcludedIds);
          }
          if (cursorId !== undefined) {
            sub = sub.where('_id', '>', cursorId);
          }
          return sub.orderBy('_id', 'asc').limit(pageLimit).as('p');
        })
        .leftJoin(DatasetDataIndexTableName, (join) =>
          join
            .onRef(`${DatasetDataIndexTableName}.dataset_data_id`, '=', 'p._id')
            .onRef(`${DatasetDataIndexTableName}.team_id`, '=', 'p.team_id')
            .onRef(`${DatasetDataIndexTableName}.dataset_id`, '=', 'p.dataset_id')
            .onRef(`${DatasetDataIndexTableName}.collection_id`, '=', 'p.collection_id')
        )
        .select(['p._id', 'p.collection_id', 'p.q', 'p.a', 'p.metadata', ...CHILD_SELECT_COLUMNS])
        .orderBy('p._id', 'asc')
        .orderBy(`${DatasetDataIndexTableName}.seq`, 'asc')
        .execute()) as Array<
        {
          _id: string;
          collection_id: string;
          q: string | null;
          a: string | null;
          metadata: unknown;
        } & ChildItemRow
      >;

      const groups = groupParentAndChildren(joinedRows);
      if (groups.length === 0) break;

      for (const group of groups) {
        signal?.throwIfAborted();
        if (includedSet !== undefined && !includedSet.has(group.parent.collection_id)) continue;
        if (filterSpec.scanExcludedSet?.has(group.parent.collection_id)) continue;
        yield DatasetDataBackupExportRowReadSchema.parse({
          q: typeof group.parent.q === 'string' ? group.parent.q : undefined,
          a: typeof group.parent.a === 'string' ? group.parent.a : undefined,
          indexes: group.indexes,
          metadata: decodeOptionalJson(group.parent.metadata)
        });
        yielded += 1;
        if (yielded >= safeMaxRows) break;
      }

      if (groups.length < pageLimit) break;
      cursorId = groups[groups.length - 1]!.parent._id;
    }
  }

  async existsExactContent({
    teamId,
    datasetId,
    collectionId,
    q,
    a = '',
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    q: string;
    a?: string;
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return false;
    }

    const found = await executor
      .selectFrom(DatasetDataTableName)
      .select('_id')
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where(sqlIndexedBinaryEq('q', q))
      .where(sqlIndexedBinaryEq('a', a))
      .limit(1)
      .executeTakeFirst();
    return found !== undefined;
  }

  /** 只从主库原始子表引用判断归属，避免把解析失败或尾空格碰撞误判为存在/不存在。 */
  async listReferencedVectorIds({
    teamId,
    datasetId,
    collectionId,
    vectorIds
  }: Parameters<DatasetDataRepository['listReferencedVectorIds']>[0]): Promise<string[]> {
    const executor = this.readDb({ useReadReplica: false });
    if (vectorIds.length === 0) return [];
    // 对齐 Mongo this.oid(...)：拒绝非法 ID 与 PAD SPACE 尾空格。
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const normalizedDatasetId = EntityIdStringSchema.parse(datasetId);
    const normalizedCollectionId = EntityIdStringSchema.parse(collectionId);
    const seenDocIds = new Set<string>();
    const results: string[] = [];

    for (const vecChunk of this.chunkBatch(vectorIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom((eb) =>
          eb
            .selectFrom(DatasetDataIndexTableName)
            .select('dataset_data_id')
            .distinct()
            .where('team_id', '=', normalizedTeamId)
            .where('dataset_id', '=', normalizedDatasetId)
            .where('collection_id', '=', normalizedCollectionId)
            .where(
              'vector_id',
              'in',
              vecChunk.map((id) => Buffer.from(id, 'utf8'))
            )
            .as('m')
        )
        .innerJoin(
          `${DatasetDataIndexTableName} as ddi`,
          'ddi.dataset_data_id',
          'm.dataset_data_id'
        )
        .select(['ddi.dataset_data_id', 'ddi.seq', 'ddi.vector_id'])
        .orderBy('ddi.dataset_data_id', 'asc')
        .orderBy('ddi.seq', 'asc')
        .execute();

      const byDoc = new Map<string, string[]>();
      for (const row of rows) {
        let list = byDoc.get(row.dataset_data_id);
        if (list === undefined) {
          list = [];
          byDoc.set(row.dataset_data_id, list);
        }
        list.push(parseOceanBaseUtf8Binary(row.vector_id));
      }

      for (const [docId, docVectorIds] of byDoc) {
        if (seenDocIds.has(docId)) continue;
        seenDocIds.add(docId);
        for (const vecId of docVectorIds) {
          if (VALID_VECTOR_ID_RE.test(vecId)) {
            results.push(vecId);
          }
        }
      }
    }

    return results;
  }

  /** 已删分块本身就是进度，不做偏移分页，也不能跳过没有向量的分块。 */
  async listDeletionBatch({
    teamId,
    datasetId,
    collectionIds,
    tx
  }: Parameters<DatasetDataRepository['listDeletionBatch']>[0]) {
    const executor = this.readDb({ tx, useReadReplica: false });
    // 对齐 Mongo this.oid(...)：拒绝非法 ID 与 PAD SPACE 尾空格。
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const normalizedDatasetId = EntityIdStringSchema.parse(datasetId);
    const all = collectionIds === 'all';
    const colChunks = all
      ? [undefined]
      : this.chunkBatch(toUniqueEntityIds(collectionIds), DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE);
    if (!all && colChunks.length === 0) {
      return [];
    }

    const collected: Array<{
      parent: { _id: string; collection_id: string; image_id: string | null };
      vectorIds: string[];
    }> = [];

    for (const colChunk of colChunks) {
      const remaining = DEFAULT_DELETION_BATCH_SIZE - collected.length;
      if (remaining <= 0) break;

      const rows = (await executor
        .selectFrom((eb) => {
          let sub = eb
            .selectFrom(DatasetDataTableName)
            .select(['_id', 'team_id', 'dataset_id', 'collection_id', 'image_id'])
            .where('team_id', '=', normalizedTeamId)
            .where('dataset_id', '=', normalizedDatasetId);
          if (colChunk !== undefined) {
            sub =
              colChunk.length === 1
                ? sub.where('collection_id', '=', colChunk[0])
                : sub.where('collection_id', 'in', colChunk);
          }
          return sub.orderBy('collection_id', 'asc').orderBy('_id', 'asc').limit(remaining).as('p');
        })
        // 将租户与集合作用域并入 LEFT JOIN ON（零额外参数），配合 fg_ddi_scope_doc_vec 覆盖扫描避免全扫与额外排序。
        .leftJoin(DatasetDataIndexTableName, (join) =>
          join
            .onRef(`${DatasetDataIndexTableName}.dataset_data_id`, '=', 'p._id')
            .onRef(`${DatasetDataIndexTableName}.team_id`, '=', 'p.team_id')
            .onRef(`${DatasetDataIndexTableName}.dataset_id`, '=', 'p.dataset_id')
            .onRef(`${DatasetDataIndexTableName}.collection_id`, '=', 'p.collection_id')
        )
        .select(['p._id', 'p.collection_id', 'p.image_id', ...CHILD_VECTOR_SELECT_COLUMNS])
        .orderBy('p.collection_id', 'asc')
        .orderBy('p._id', 'asc')
        .orderBy(`${DatasetDataIndexTableName}.seq`, 'asc')
        .execute()) as Array<
        { _id: string; collection_id: string; image_id: string | null } & ChildVectorRow
      >;

      collected.push(...groupParentAndVectorIds(rows));
    }

    return collected.map(({ parent, vectorIds }) => {
      try {
        return {
          ...this.parseRow(
            {
              _id: parent._id,
              collectionId: parent.collection_id,
              imageId: all ? undefined : parent.image_id
            },
            DatasetDataDeletionReadSchema
          ),
          datasetId: normalizedDatasetId,
          vectorIds
        };
      } catch (error) {
        if (!(error instanceof DbRecordCorruptedError)) throw error;
        return { invalidCollectionId: this.parseRow(parent.collection_id, EntityIdSchema) };
      }
    });
  }

  async deleteBatch({
    teamId,
    datasetId,
    ids,
    tx
  }: Parameters<DatasetDataRepository['deleteBatch']>[0]): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    // 对齐 Mongo this.oid(...)：先于 validIds 空数组早退严格校验，防止尾空格误删。
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const normalizedDatasetId = EntityIdStringSchema.parse(datasetId);
    const validIds = toUniqueEntityIds(ids);
    if (validIds.length === 0) return 0;

    return writeTx.run(async (exec) => {
      let deletedTotal = 0;
      for (const idChunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        // 先删父表再删子表，与 lockParentAndIndexes 保持父→子锁序，防止 0 子行竞态留孤儿及 AB-BA 死锁。
        const res = await exec
          .deleteFrom(DatasetDataTableName)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('_id', 'in', idChunk)
          .executeTakeFirst();
        await exec
          .deleteFrom(DatasetDataIndexTableName)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('dataset_data_id', 'in', idChunk)
          .execute();
        deletedTotal += Number(res?.numDeletedRows ?? 0n);
      }
      return deletedTotal;
    });
  }

  async listVectorTargets({
    teamId,
    datasetIds,
    collectionIds,
    afterId,
    tx
  }: Parameters<DatasetDataRepository['listVectorTargets']>[0]) {
    const executor = this.readDb({ tx });
    // 对齐 Mongo this.oid(...)：先于空数组早退严格校验所有必填 ID、数组元素与游标。
    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const normalizedDatasetIds = datasetIds.map((id) => EntityIdStringSchema.parse(id));
    const normalizedCollectionIds =
      collectionIds !== undefined
        ? collectionIds.map((id) => EntityIdStringSchema.parse(id))
        : undefined;
    const normalizedAfterId = afterId ? EntityIdStringSchema.parse(afterId) : undefined;
    if (normalizedDatasetIds.length === 0) return [];
    if (normalizedCollectionIds !== undefined && normalizedCollectionIds.length === 0) return [];

    const byId = new Map<
      string,
      { _id: string; datasetId: string; collectionId: string; vectorIds: string[] }
    >();

    for (const dsChunk of this.chunkBatch(normalizedDatasetIds, 400)) {
      const colChunks =
        normalizedCollectionIds !== undefined
          ? this.chunkBatch(
              normalizedCollectionIds,
              Math.max(1, Math.min(400, DEFAULT_OCEANBASE_MAX_BIND_PARAMS - 2 - dsChunk.length))
            )
          : [undefined];

      for (const colChunk of colChunks) {
        const rows = (await executor
          .selectFrom((eb) => {
            let sub = eb
              .selectFrom(DatasetDataTableName)
              .select(['_id', 'team_id', 'dataset_id', 'collection_id'])
              .where('team_id', '=', normalizedTeamId)
              .where('dataset_id', 'in', dsChunk)
              .where((innerEb) =>
                innerEb.exists(
                  innerEb
                    .selectFrom(DatasetDataIndexTableName)
                    .select('dataset_data_id')
                    .whereRef(
                      `${DatasetDataIndexTableName}.dataset_data_id`,
                      '=',
                      `${DatasetDataTableName}._id`
                    )
                    .whereRef(
                      `${DatasetDataIndexTableName}.team_id`,
                      '=',
                      `${DatasetDataTableName}.team_id`
                    )
                    .whereRef(
                      `${DatasetDataIndexTableName}.dataset_id`,
                      '=',
                      `${DatasetDataTableName}.dataset_id`
                    )
                    .whereRef(
                      `${DatasetDataIndexTableName}.collection_id`,
                      '=',
                      `${DatasetDataTableName}.collection_id`
                    )
                )
              );
            if (colChunk !== undefined) {
              sub = sub.where('collection_id', 'in', colChunk);
            }
            if (normalizedAfterId !== undefined) {
              sub = sub.where('_id', '>', normalizedAfterId);
            }
            return sub.orderBy('_id', 'asc').limit(VECTOR_TARGETS_BATCH_SIZE).as('p');
          })
          .leftJoin(DatasetDataIndexTableName, (join) =>
            join
              .onRef(`${DatasetDataIndexTableName}.dataset_data_id`, '=', 'p._id')
              .onRef(`${DatasetDataIndexTableName}.team_id`, '=', 'p.team_id')
              .onRef(`${DatasetDataIndexTableName}.dataset_id`, '=', 'p.dataset_id')
              .onRef(`${DatasetDataIndexTableName}.collection_id`, '=', 'p.collection_id')
          )
          .select(['p._id', 'p.dataset_id', 'p.collection_id', ...CHILD_VECTOR_SELECT_COLUMNS])
          .orderBy('p._id', 'asc')
          .orderBy(`${DatasetDataIndexTableName}.seq`, 'asc')
          .execute()) as Array<
          { _id: string; dataset_id: string; collection_id: string } & ChildVectorRow
        >;

        for (const group of groupParentAndVectorIds(rows)) {
          if (byId.has(group.parent._id)) continue;
          byId.set(group.parent._id, {
            _id: group.parent._id,
            datasetId: group.parent.dataset_id,
            collectionId: group.parent.collection_id,
            vectorIds: group.vectorIds
          });
        }
      }
    }

    return [...byId.values()]
      .sort((a, b) => compareOceanBaseUtf8(a._id, b._id))
      .slice(0, VECTOR_TARGETS_BATCH_SIZE);
  }

  async listBatchForClearing({
    teamId,
    datasetId,
    collectionId,
    limit,
    tx
  }: Parameters<DatasetDataRepository['listBatchForClearing']>[0]) {
    const executor = this.readDb({ tx });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, { defaultLimit: 500, maxLimit: 2000 });
    const rows = (await executor
      .selectFrom((eb) =>
        eb
          .selectFrom(DatasetDataTableName)
          .select(['_id', 'team_id', 'dataset_id', 'collection_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('collection_id', '=', normalizedCollectionId)
          .orderBy('_id', 'asc')
          .limit(safeLimit)
          .as('p')
      )
      .leftJoin(DatasetDataIndexTableName, (join) =>
        join
          .onRef(`${DatasetDataIndexTableName}.dataset_data_id`, '=', 'p._id')
          .onRef(`${DatasetDataIndexTableName}.team_id`, '=', 'p.team_id')
          .onRef(`${DatasetDataIndexTableName}.dataset_id`, '=', 'p.dataset_id')
          .onRef(`${DatasetDataIndexTableName}.collection_id`, '=', 'p.collection_id')
      )
      .select(['p._id', ...CHILD_VECTOR_SELECT_COLUMNS])
      .orderBy('p._id', 'asc')
      .orderBy(`${DatasetDataIndexTableName}.seq`, 'asc')
      .execute()) as Array<{ _id: string } & ChildVectorRow>;

    return groupParentAndVectorIds(rows).map(({ parent, vectorIds }) => ({
      _id: parent._id,
      vectorIds
    }));
  }

  async existsBySynonymVersionNotEqual({
    teamId,
    datasetId,
    version,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    version: number;
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return false;
    }

    const found = await executor
      .selectFrom(DatasetDataTableName)
      .select('_id')
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where((eb) =>
        eb.or([eb('synonym_version', 'is', null), eb('synonym_version', '<>', version)])
      )
      .limit(1)
      .executeTakeFirst();
    return found !== undefined;
  }

  async countByDatasets({
    scopes,
    tx,
    useReadReplica
  }: {
    scopes: readonly { teamId: string; datasetId: string }[];
  } & DbReadOptions): Promise<DatasetDataDatasetCountDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const byTeam = new Map<string, Set<string>>();
    for (const scope of scopes) {
      const normalizedTeamId = this.tryNormalizeId(scope.teamId);
      const normalizedDatasetId = this.tryNormalizeId(scope.datasetId);
      if (normalizedTeamId === null || normalizedDatasetId === null) continue;
      let set = byTeam.get(normalizedTeamId);
      if (set === undefined) {
        set = new Set();
        byTeam.set(normalizedTeamId, set);
      }
      set.add(normalizedDatasetId);
    }
    if (byTeam.size === 0) return [];

    const teamGroups: Array<{ teamId: string; datasetIds: string[] }> = [];
    for (const [teamId, datasetIdSet] of byTeam) {
      for (const datasetChunk of this.chunkBatch(
        [...datasetIdSet],
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
      )) {
        teamGroups.push({ teamId, datasetIds: datasetChunk });
      }
    }

    const batches = chunkOceanBaseByParamBudget({
      items: teamGroups,
      estimateParams: (group) => 1 + group.datasetIds.length,
      maxParams: DEFAULT_OCEANBASE_MAX_BIND_PARAMS
    });

    const totalsByDatasetId = new Map<string, number>();
    for (const batch of batches) {
      const rows = await executor
        .selectFrom(DatasetDataTableName)
        .select(['dataset_id', (eb) => eb.fn.countAll<string | number>().as('total')])
        .where((eb) =>
          eb.or(
            batch.map((group) =>
              group.datasetIds.length === 1
                ? eb.and([
                    eb('team_id', '=', group.teamId),
                    eb('dataset_id', '=', group.datasetIds[0]!)
                  ])
                : eb.and([
                    eb('team_id', '=', group.teamId),
                    eb('dataset_id', 'in', group.datasetIds)
                  ])
            )
          )
        )
        .groupBy('dataset_id')
        .execute();

      for (const row of rows) {
        const parsed = this.parseList(
          [{ datasetId: row.dataset_id, total: Number(row.total ?? 0) }],
          DatasetDataDatasetCountAggRowSchema
        )[0];
        if (parsed !== undefined) {
          totalsByDatasetId.set(
            parsed.datasetId,
            (totalsByDatasetId.get(parsed.datasetId) ?? 0) + parsed.total
          );
        }
      }
    }

    return [...totalsByDatasetId.entries()].map(([datasetId, total]) => ({ datasetId, total }));
  }

  async countByCollections({
    teamId,
    datasetId,
    collectionIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
  } & DbReadOptions): Promise<DatasetDataCollectionCountDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const uniqueCollectionIds = toUniqueEntityIds(collectionIds);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      uniqueCollectionIds.length === 0
    ) {
      return [];
    }

    const results: DatasetDataCollectionCountDTO[] = [];
    for (const colChunk of this.chunkBatch(
      uniqueCollectionIds,
      DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
    )) {
      const rows = await executor
        .selectFrom(DatasetDataTableName)
        .select(['collection_id', (eb) => eb.fn.countAll<string | number>().as('cnt')])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('collection_id', 'in', colChunk)
        .groupBy('collection_id')
        .execute();

      results.push(
        ...this.parseList(
          rows.map((row) => ({ collectionId: row.collection_id, count: Number(row.cnt ?? 0) })),
          DatasetDataCollectionCountAggRowSchema
        )
      );
    }
    return results;
  }

  async countTrainingStatusByCollections({
    teamId,
    datasetId,
    collectionIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
  } & DbReadOptions): Promise<DatasetDataCollectionTrainingStatusCounts[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const uniqueCollectionIds = toUniqueEntityIds(collectionIds);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      uniqueCollectionIds.length === 0
    ) {
      return [];
    }

    const results: DatasetDataCollectionTrainingStatusCounts[] = [];
    for (const colChunk of this.chunkBatch(
      uniqueCollectionIds,
      DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
    )) {
      const rows = await executor
        .selectFrom(DatasetDataTableName)
        .select(['collection_id', ...buildTrainingStatusCountExpressions()])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('collection_id', 'in', colChunk)
        .where(exactStatusInSql('index_status', ALL_TRAINING_STATUSES))
        .groupBy('collection_id')
        .execute();

      results.push(
        ...this.parseList(
          rows.map((row) => ({
            collectionId: row.collection_id,
            ...toNumericTrainingStatusCounts(row)
          })),
          CollectionTrainingStatusAggRowSchema
        )
      );
    }
    return results;
  }

  async getCollectionTrainingDetailCounts({
    teamId,
    datasetId,
    collectionId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
  } & DbReadOptions): Promise<DatasetDataCollectionDetailCounts | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetDataTableName)
      .select([
        (eb) => eb.fn.countAll<string | number>().as('count'),
        sql<
          string | number
        >`SUM(CASE WHEN ${sqlIndexedBinaryEq('index_status', DatasetDataIndexStatusEnum.indexed)} OR (${sql.ref('index_status')} IS NULL AND ${sql.ref('index_status_is_null')} = 0) THEN 1 ELSE 0 END)`.as(
          'trainedCount'
        ),
        ...buildTrainingStatusCountExpressions(),
        sql<
          string | number
        >`SUM(CASE WHEN ${sqlIndexedBinaryEq('index_status', DatasetDataIndexStageEnum.rebuildIndexRunning)} AND ${notErrorSql('index_error')} THEN 1 ELSE 0 END)`.as(
          'rebuildIndexRunningCount'
        ),
        sql<
          string | number
        >`SUM(CASE WHEN ${sqlIndexedBinaryEq('index_status', DatasetDataIndexStageEnum.rebuildSynonymRunning)} AND ${notErrorSql('index_error')} THEN 1 ELSE 0 END)`.as(
          'rebuildSynonymRunningCount'
        )
      ])
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .executeTakeFirst();

    const totalCount = Number(row?.count ?? 0);
    if (totalCount === 0) {
      return null;
    }

    return this.parseRow(
      {
        count: totalCount,
        trainedCount: Number(row?.trainedCount ?? 0),
        ...toNumericTrainingStatusCounts(row ?? {}),
        rebuildIndexRunningCount: Number(row?.rebuildIndexRunningCount ?? 0),
        rebuildSynonymRunningCount: Number(row?.rebuildSynonymRunningCount ?? 0)
      },
      CollectionDetailCountsAggRowSchema
    );
  }

  async existsTrainingWork({
    teamId,
    datasetId,
    collectionId,
    collectionIds,
    excludedCollectionIds,
    mode,
    synonymEnabled = false,
    tx,
    useReadReplica
  }: Parameters<DatasetDataRepository['existsTrainingWork']>[0]): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return false;
    }

    const collectionScope = resolveEntityIdScope({
      singleId: collectionId,
      multiIds: collectionIds
    });
    if (collectionScope === null) {
      return false;
    }

    const excludedList =
      excludedCollectionIds && excludedCollectionIds.length > 0
        ? toUniqueEntityIds(excludedCollectionIds)
        : [];
    const excludedSet = new Set(excludedList);
    let effectiveCollectionIds = collectionScope;
    if (effectiveCollectionIds !== undefined && excludedSet.size > 0) {
      effectiveCollectionIds = effectiveCollectionIds.filter((id) => !excludedSet.has(id));
      if (effectiveCollectionIds.length === 0) {
        return false;
      }
    }

    const modeWhere = (eb: ExpressionBuilder<DatasetDataDatabase, typeof DatasetDataTableName>) => {
      if (mode === 'allTraining') {
        return exactStatusInSql('index_status', ALL_TRAINING_STATUSES);
      }
      if (mode === 'documentWork') {
        return exactStatusInSql('index_status', DOCUMENT_WORK_STATUSES);
      }
      return eb.and([
        exactStatusInSql('index_status', runnableStatusList(synonymEnabled)),
        notErrorSql('index_error')
      ]);
    };

    const canInlineExclude =
      effectiveCollectionIds === undefined &&
      excludedList.length > 0 &&
      excludedList.length <= DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE;
    const needsScanExclude =
      effectiveCollectionIds === undefined &&
      excludedList.length > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE;

    const colChunks =
      effectiveCollectionIds !== undefined
        ? this.chunkBatch(effectiveCollectionIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)
        : [undefined];

    for (const colChunk of colChunks) {
      if (needsScanExclude) {
        let cursor: string | undefined;
        while (true) {
          const page = await executor
            .selectFrom(DatasetDataTableName)
            .select('collection_id')
            .distinct()
            .where('team_id', '=', normalizedTeamId)
            .where('dataset_id', '=', normalizedDatasetId)
            .where(modeWhere)
            .$if(cursor !== undefined, (qb) => qb.where('collection_id', '>', cursor!))
            .orderBy('collection_id', 'asc')
            .limit(100)
            .execute();
          if (page.length === 0) break;
          if (page.some((row) => !excludedSet.has(row.collection_id))) {
            return true;
          }
          if (page.length < 100) break;
          cursor = page[page.length - 1]!.collection_id;
        }
        continue;
      }

      const found = await executor
        .selectFrom(DatasetDataTableName)
        .select('_id')
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where(modeWhere)
        .$if(colChunk !== undefined, (qb) =>
          colChunk!.length === 1
            ? qb.where('collection_id', '=', colChunk![0]!)
            : qb.where('collection_id', 'in', colChunk!)
        )
        .$if(colChunk === undefined && canInlineExclude, (qb) =>
          qb.where('collection_id', 'not in', excludedList)
        )
        .limit(1)
        .executeTakeFirst();
      if (found !== undefined) {
        return true;
      }
    }

    return false;
  }

  async existsRunnableWorkItem({
    teamId,
    datasetId,
    collectionId,
    id,
    indexStatus,
    synonymEnabled,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    indexStatus?: string;
    synonymEnabled: boolean;
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    const normalizedId = this.tryNormalizeId(id);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null ||
      normalizedId === null
    ) {
      return false;
    }

    const found = await executor
      .selectFrom(DatasetDataTableName)
      .select('_id')
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where('_id', '=', normalizedId)
      .where(
        indexStatus !== undefined
          ? sqlIndexedBinaryEq('index_status', indexStatus)
          : exactStatusInSql('index_status', runnableStatusList(synonymEnabled))
      )
      .where(notErrorSql('index_error'))
      .limit(1)
      .executeTakeFirst();
    return found !== undefined;
  }

  async findCollectionIdsWithRunnableIndex({
    teamId,
    datasetId,
    collectionIds,
    synonymEnabled,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
    synonymEnabled: boolean;
  } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const uniqueCollectionIds = toUniqueEntityIds(collectionIds);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      uniqueCollectionIds.length === 0
    ) {
      return [];
    }

    const foundSet = new Set<string>();
    for (const colChunk of this.chunkBatch(
      uniqueCollectionIds,
      DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
    )) {
      const rows = await executor
        .selectFrom(DatasetDataTableName)
        .select('collection_id')
        .distinct()
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('collection_id', 'in', colChunk)
        .where(exactStatusInSql('index_status', runnableStatusList(synonymEnabled)))
        .where(notErrorSql('index_error'))
        .execute();
      for (const parsed of this.parseList(
        rows.map((row) => ({ _id: row.collection_id })),
        GroupIdAggRowSchema
      )) {
        foundSet.add(parsed._id);
      }
    }
    return [...foundSet];
  }

  async listRebuildPage({
    teamId,
    datasetId,
    collectionIds: ids,
    after: cursor,
    synonymVersion,
    limit,
    tx
  }: Parameters<DatasetDataRepository['listRebuildPage']>[0]): Promise<
    { _id: string; collectionId: string }[]
  > {
    const executor = this.readDb({ tx, useReadReplica: false });
    // 与 Mongo 基线一致：先规范并校验文档/断点 ID，空文档列表直接返回空；查询时才校验 teamId/datasetId。
    const collectionIds = ids.map((id) => EntityIdStringSchema.parse(id));
    const after = cursor && {
      collectionId: EntityIdStringSchema.parse(cursor.collectionId),
      dataId: EntityIdStringSchema.parse(cursor.dataId)
    };
    if (collectionIds.length === 0) return [];

    const read = async (pageIds: readonly string[], size: number | null, dataId?: string) => {
      const safeTeamId = EntityIdStringSchema.parse(teamId);
      const safeDatasetId = EntityIdStringSchema.parse(datasetId);
      let query = executor
        .selectFrom(DatasetDataTableName)
        .select(['_id', 'collection_id'])
        .where('team_id', '=', safeTeamId)
        .where('dataset_id', '=', safeDatasetId);
      query =
        pageIds.length === 1
          ? query.where('collection_id', '=', pageIds[0]!)
          : query.where('collection_id', 'in', [...pageIds]);
      if (dataId !== undefined) {
        query = query.where('_id', '>', dataId);
      }
      query = query.where(buildRebuildableSql(synonymVersion));
      query = query.orderBy('collection_id', 'asc');
      query = query.orderBy('_id', 'asc');
      if (size !== null) {
        query = query.limit(size);
      }
      return query.execute();
    };

    // 跨批先通过文档等值 + 分块主键范围定位断点。把两个游标拼成 OR 会重扫大文档前缀。
    const continuing = after !== undefined && collectionIds.includes(after.collectionId);
    // 对齐 Mongo 基线：无断点或断点不在请求集合内时，limit <= 0 不触达查询直接返回空；
    // 续读时 limit = 0 表示当前集合不限条，负值在构造 SQL 前按绝对值归一且不续读后续集合。
    if (!continuing && limit <= 0) {
      return [];
    }
    const readSize = limit === 0 ? null : Math.abs(limit);
    const rows: Array<{ _id: string; collection_id: string }> = continuing
      ? [...(await read([after.collectionId], readSize, after.dataId))]
      : [];
    if (limit > 0) {
      const rest = Array.from(
        new Set(
          after
            ? collectionIds.filter((id) => compareOceanBaseUtf8(id, after.collectionId) > 0)
            : collectionIds
        )
      ).sort(compareOceanBaseUtf8);
      // 按 UTF-8 字节序分批查询，保持跨批 (collection_id ASC, _id ASC) 全局顺序且单条 SQL 绑定参数受控。
      for (const chunk of this.chunkBatch(rest, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        if (rows.length >= limit) break;
        rows.push(...(await read(chunk, limit - rows.length)));
      }
    }
    // 坏行必须逐行严格解析（与传统 Mongo 基线一致），不得用 parseList 跳过。
    return rows.map((row) =>
      this.parseRow({ _id: row._id, collectionId: row.collection_id }, RebuildPageRowSchema)
    );
  }

  async listRunnableIndexWork({
    teamId,
    datasetId,
    collectionId,
    synonymEnabled,
    limit = DEFAULT_TRAINING_PAGE_SIZE,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    synonymEnabled: boolean;
    limit?: number;
  } & DbReadOptions): Promise<DatasetDataTrainingWorkItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_TRAINING_PAGE_SIZE,
      maxLimit: MAX_TRAINING_PAGE_SIZE
    });
    const rows = await executor
      .selectFrom(DatasetDataTableName)
      .select(PARENT_TRAINING_WORK_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where(exactStatusInSql('index_status', runnableStatusList(synonymEnabled)))
      .where(notErrorSql('index_error'))
      .limit(safeLimit)
      .execute();

    return this.parseList(
      rows.map((row) => ({
        _id: row._id,
        tmbId: row.tmb_id,
        q: row.q,
        a: row.a,
        imageId: row.image_id,
        imageDescMap: decodeOptionalJson(row.image_desc_map),
        draftIndexes: decodeOptionalJson(row.draft_indexes),
        indexStatus: decodeIndexStatus(row.index_status, row.index_status_is_null),
        trainingIndexSize: row.training_index_size
      })),
      DatasetDataTrainingWorkItemReadSchema
    );
  }

  async findRunnableIndexWorkById({
    teamId,
    datasetId,
    collectionId,
    id,
    synonymEnabled,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    synonymEnabled: boolean;
  } & DbReadOptions): Promise<DatasetDataTrainingWorkItemDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    const normalizedId = this.tryNormalizeId(id);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null ||
      normalizedId === null
    ) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetDataTableName)
      .select(PARENT_TRAINING_WORK_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where('_id', '=', normalizedId)
      .where(exactStatusInSql('index_status', runnableStatusList(synonymEnabled)))
      .where(notErrorSql('index_error'))
      .limit(1)
      .executeTakeFirst();
    if (row === undefined) return null;

    return this.parseRow(
      {
        _id: row._id,
        tmbId: row.tmb_id,
        q: row.q,
        a: row.a,
        imageId: row.image_id,
        imageDescMap: decodeOptionalJson(row.image_desc_map),
        draftIndexes: decodeOptionalJson(row.draft_indexes),
        indexStatus: decodeIndexStatus(row.index_status, row.index_status_is_null),
        trainingIndexSize: row.training_index_size
      },
      DatasetDataTrainingWorkItemReadSchema
    );
  }

  async claimRebuildBatchRunning({
    teamId,
    datasetId,
    collectionId,
    synonymEnabled,
    claims,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    synonymEnabled: boolean;
    claims: readonly DatasetDataRebuildBatchClaim[];
    tx?: DbSession;
  }): Promise<DatasetDataTrainingWorkItemDTO[]> {
    const executor = this.db(tx);
    if (tx === undefined) {
      throw new DbConfigurationError(
        'Dataset training rebuild claim requires an active OceanBase transaction'
      );
    }

    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return [];
    }

    const resolvedClaims = claims
      .map((claim) => ({
        pending: claim.pending,
        running: claim.running,
        ids: toUniqueEntityIds(claim.ids)
      }))
      .filter((claim) => claim.ids.length > 0);
    if (resolvedClaims.length === 0) {
      return [];
    }

    const runnableStatuses = runnableStatusList(synonymEnabled);
    for (const claim of resolvedClaims) {
      for (const idChunk of this.chunkBatch(claim.ids, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        // 1:1 对齐 Mongo bulkWrite：显式 indexStatus: claim.pending 覆盖可运行集合条件；回读 SELECT 保留 runnableStatuses 过滤。
        await executor
          .updateTable(DatasetDataTableName)
          .set({ index_status: claim.running, index_status_is_null: 0 })
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('collection_id', '=', normalizedCollectionId)
          .where('_id', 'in', idChunk)
          .where(sqlIndexedBinaryEq('index_status', claim.pending))
          .where(notErrorSql('index_error'))
          .executeTakeFirst();
      }
    }

    const seen = new Set<string>();
    const results: DatasetDataTrainingWorkItemDTO[] = [];
    for (const claim of resolvedClaims) {
      for (const idChunk of this.chunkBatch(claim.ids, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const rows = await executor
          .selectFrom(DatasetDataTableName)
          .select(PARENT_TRAINING_WORK_COLUMNS)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('collection_id', '=', normalizedCollectionId)
          .where('_id', 'in', idChunk)
          .where(exactStatusInSql('index_status', runnableStatuses))
          .where(sqlIndexedBinaryEq('index_status', claim.running))
          .where(notErrorSql('index_error'))
          .execute();
        for (const row of rows) {
          if (seen.has(row._id)) continue;
          seen.add(row._id);
          const parsed = this.parseList(
            [
              {
                _id: row._id,
                tmbId: row.tmb_id,
                q: row.q,
                a: row.a,
                imageId: row.image_id,
                imageDescMap: decodeOptionalJson(row.image_desc_map),
                draftIndexes: decodeOptionalJson(row.draft_indexes),
                indexStatus: decodeIndexStatus(row.index_status, row.index_status_is_null),
                trainingIndexSize: row.training_index_size
              }
            ],
            DatasetDataTrainingWorkItemReadSchema
          );
          if (parsed[0] !== undefined) {
            results.push(parsed[0]);
          }
        }
      }
    }

    return results;
  }

  async findTrainingTaskById({
    id,
    scope,
    tx,
    useReadReplica
  }: {
    id: string;
    scope?: { teamId: string; datasetId: string; collectionId: string };
  } & DbReadOptions): Promise<DatasetDataDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return null;

    let normalizedScope: { teamId: string; datasetId: string; collectionId: string } | undefined;
    if (scope !== undefined) {
      const normalizedTeamId = this.tryNormalizeId(scope.teamId);
      const normalizedDatasetId = this.tryNormalizeId(scope.datasetId);
      const normalizedCollectionId = this.tryNormalizeId(scope.collectionId);
      if (
        normalizedTeamId === null ||
        normalizedDatasetId === null ||
        normalizedCollectionId === null
      ) {
        return null;
      }
      normalizedScope = {
        teamId: normalizedTeamId,
        datasetId: normalizedDatasetId,
        collectionId: normalizedCollectionId
      };
    }

    const group = await this.findFullByIdJoined(executor, normalizedId, {
      statuses: TRAINING_TASK_STATUSES,
      ...(normalizedScope !== undefined ? { scope: normalizedScope } : {})
    });
    return group !== null ? this.parseRow(mapFullParentRow(group.parent, group.indexes)) : null;
  }

  async findEditableTrainingItem({
    teamId,
    datasetId,
    collectionId,
    taskId,
    onlyWithError,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId: string;
    onlyWithError: boolean;
  } & DbReadOptions): Promise<DatasetDataEditableTrainingItemDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    const normalizedTaskId = this.tryNormalizeId(taskId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null ||
      normalizedTaskId === null
    ) {
      return null;
    }

    let query = executor
      .selectFrom(DatasetDataTableName)
      .leftJoin(
        DatasetDataIndexTableName,
        `${DatasetDataIndexTableName}.dataset_data_id`,
        `${DatasetDataTableName}._id`
      )
      .select([...PARENT_EDITABLE_TRAINING_COLUMNS, ...CHILD_SELECT_COLUMNS])
      .where(`${DatasetDataTableName}.team_id`, '=', normalizedTeamId)
      .where(`${DatasetDataTableName}.dataset_id`, '=', normalizedDatasetId)
      .where(`${DatasetDataTableName}.collection_id`, '=', normalizedCollectionId)
      .where(`${DatasetDataTableName}._id`, '=', normalizedTaskId)
      .where(exactStatusInSql(`${DatasetDataTableName}.index_status`, DOCUMENT_TRAINING_STATUSES));
    if (onlyWithError) {
      query = query.where(`${DatasetDataTableName}.index_error`, '=', 1);
    }

    const rows = (await query
      .orderBy(`${DatasetDataIndexTableName}.seq`, 'asc')
      .execute()) as Array<
      Pick<DatasetDataSelectableRow, '_id' | 'q' | 'a' | 'image_id'> & ChildItemRow
    >;
    const group = groupParentAndChildren(rows)[0];
    if (group === undefined) return null;

    return this.parseRow(
      {
        _id: group.parent._id,
        q: group.parent.q,
        a: group.parent.a,
        imageId: group.parent.image_id,
        indexes: group.indexes
      },
      DatasetDataEditableTrainingItemReadSchema
    );
  }

  async findEnhancementStateById({
    id,
    teamId,
    datasetId,
    collectionId,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    datasetId: string;
    collectionId: string;
  } & DbReadOptions): Promise<DatasetDataEnhancementStateDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedId === null ||
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetDataTableName)
      .select(['_id', 'index_status', 'index_status_is_null', 'index_error'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .limit(1)
      .executeTakeFirst();
    if (row === undefined) return null;
    return this.parseRow(
      {
        _id: row._id,
        indexStatus: decodeIndexStatus(row.index_status, row.index_status_is_null),
        indexError: parseOceanBaseTinyIntBoolean(row.index_error)
      },
      DatasetDataEnhancementStateReadSchema
    );
  }

  async commitEnhancementStage({
    id,
    teamId,
    datasetId,
    collectionId,
    expectedStatus,
    nextStatus,
    patch,
    draftIndexes,
    tx
  }: {
    id: string;
    teamId: string;
    datasetId: string;
    collectionId: string;
    expectedStatus: DatasetDataIndexStageEnum;
    nextStatus: DatasetDataIndexStageEnum;
    patch?: { q?: string; imageDescMap?: Record<string, string> };
    draftIndexes?: readonly DatasetDataDraftIndexWriteInput[];
  } & DbWriteOptions): Promise<'committed' | 'already_committed' | 'aborted'> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedId === null ||
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return 'aborted';
    }

    const parsedDraftIndexes = draftIndexes?.map((item) =>
      DatasetDataDraftIndexWriteSchema.parse(item)
    );

    return writeTx.run(async (exec) => {
      const latest = await exec
        .selectFrom(DatasetDataTableName)
        .select(PARENT_ENHANCEMENT_STATE_COLUMNS)
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('collection_id', '=', normalizedCollectionId)
        .forUpdate()
        .executeTakeFirst();
      if (latest === undefined) {
        return 'aborted';
      }

      if (latest.index_status === expectedStatus && latest.index_error !== 1) {
        const updatePayload: UpdateObject<DatasetDataDatabase, typeof DatasetDataTableName> = {
          index_status: nextStatus,
          index_status_is_null: 0,
          ...(patch?.q !== undefined ? { q: sqlOceanBaseUtf8Bin(patch.q) } : {}),
          ...(patch?.imageDescMap !== undefined
            ? { image_desc_map: sqlOceanBaseJson(patch.imageDescMap) }
            : {})
        };
        if (parsedDraftIndexes && parsedDraftIndexes.length > 0) {
          const decoded = decodeOptionalJson(latest.draft_indexes);
          const existingDrafts = Array.isArray(decoded) ? decoded : [];
          updatePayload.draft_indexes = sqlOceanBaseJson([
            ...existingDrafts,
            ...parsedDraftIndexes
          ]);
        }

        await exec
          .updateTable(DatasetDataTableName)
          .set(updatePayload)
          .where('_id', '=', normalizedId)
          .executeTakeFirst();
        return 'committed';
      }

      const parsedLatest = this.parseRow(
        {
          _id: latest._id,
          indexStatus: decodeIndexStatus(latest.index_status, latest.index_status_is_null),
          indexError: parseOceanBaseTinyIntBoolean(latest.index_error)
        },
        DatasetDataEnhancementStateReadSchema
      );
      return parsedLatest.indexError !== true && parsedLatest.indexStatus !== expectedStatus
        ? 'already_committed'
        : 'aborted';
    });
  }

  async markRunnableWorkItemFailed({
    teamId,
    datasetId,
    collectionId,
    id,
    expectedStatus,
    synonymEnabled,
    errorMsg,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    expectedStatus?: string;
    synonymEnabled: boolean;
    errorMsg: string;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    const normalizedId = this.tryNormalizeId(id);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null ||
      normalizedId === null
    ) {
      return false;
    }

    const res = await executor
      .updateTable(DatasetDataTableName)
      .set({ index_error: 1, index_error_msg: sqlOceanBaseUtf8Bin(errorMsg) })
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where('_id', '=', normalizedId)
      .where(
        expectedStatus !== undefined
          ? sqlIndexedBinaryEq('index_status', expectedStatus)
          : exactStatusInSql('index_status', runnableStatusList(synonymEnabled))
      )
      .where(notErrorSql('index_error'))
      .executeTakeFirst();
    return Number(res?.numUpdatedRows ?? 0n) > 0;
  }

  async advanceRunnableWorkItemStage({
    teamId,
    datasetId,
    collectionId,
    id,
    expectedStatus,
    nextStatus,
    synonymEnabled: _synonymEnabled,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    expectedStatus: DatasetDataIndexStageEnum;
    nextStatus: DatasetDataIndexStageEnum;
    synonymEnabled: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    const normalizedId = this.tryNormalizeId(id);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null ||
      normalizedId === null
    ) {
      return false;
    }

    // 1:1 对齐 Mongo updateOne：显式 indexStatus: expectedStatus 覆盖 buildRunnableIndexMatch 集合条件。
    const res = await executor
      .updateTable(DatasetDataTableName)
      .set({ index_status: nextStatus, index_status_is_null: 0 })
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where('_id', '=', normalizedId)
      .where(sqlIndexedBinaryEq('index_status', expectedStatus))
      .where(notErrorSql('index_error'))
      .executeTakeFirst();
    return Number(res?.numUpdatedRows ?? 0n) > 0;
  }

  async markCollectionsRebuildPending({
    teamId,
    datasetId,
    dataIds,
    indexStatus,
    synonymVersion,
    tx
  }: Parameters<DatasetDataRepository['markCollectionsRebuildPending']>[0]): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const uniqueDataIds = toUniqueEntityIds(dataIds);
    if (normalizedTeamId === null || normalizedDatasetId === null || uniqueDataIds.length === 0) {
      return 0;
    }

    const runUpdate = async (exec: Kysely<DatasetDataDatabase>) => {
      let modified = 0;
      for (const idChunk of this.chunkBatch(uniqueDataIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const res = await exec
          .updateTable(DatasetDataTableName)
          .set({
            index_status: indexStatus,
            index_status_is_null: 0,
            index_error: null,
            index_error_msg: null,
            training_index_size: null,
            synonym_rebuilding_version: null
          })
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('_id', 'in', idChunk)
          .where(buildRebuildableSql(synonymVersion))
          .executeTakeFirst();
        modified += Number(res?.numChangedRows ?? res?.numUpdatedRows ?? 0n);
      }
      return modified;
    };

    if (uniqueDataIds.length > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE && tx === undefined) {
      return writeTx.run((exec) => runUpdate(exec));
    }
    return runUpdate(writeTx.executor);
  }

  async advanceImageParseWithEdit({
    teamId,
    datasetId,
    collectionId,
    taskId,
    onlyWithError,
    edit,
    nextStatus,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId?: string;
    onlyWithError: boolean;
    edit: { q?: string; a?: string; chunkIndex?: number };
    nextStatus: DatasetDataIndexStageEnum.auto | DatasetDataIndexStageEnum.index;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return 0;
    }

    let normalizedTaskId: string | undefined;
    if (taskId !== undefined) {
      const parsed = this.tryNormalizeId(taskId);
      if (parsed === null) return 0;
      normalizedTaskId = parsed;
    }

    let query = executor
      .updateTable(DatasetDataTableName)
      .set({
        ...omitUndefinedFields({
          q: edit.q !== undefined ? sqlOceanBaseUtf8Bin(edit.q) : undefined,
          a: edit.a !== undefined ? sqlOceanBaseUtf8Bin(edit.a) : undefined,
          chunk_index: edit.chunkIndex
        }),
        index_status: nextStatus,
        index_status_is_null: 0,
        index_error: null,
        index_error_msg: null
      })
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where(sqlIndexedBinaryEq('index_status', DatasetDataIndexStageEnum.imageParse));
    if (normalizedTaskId !== undefined) {
      query = query.where('_id', '=', normalizedTaskId);
    }
    if (onlyWithError) {
      query = query.where('index_error', '=', 1);
    }

    const res = await query.limit(1).executeTakeFirst();
    return Number(res?.numChangedRows ?? res?.numUpdatedRows ?? 0n);
  }

  async retryEditableDocumentTrainingItems({
    teamId,
    datasetId,
    collectionId,
    taskId,
    onlyWithError,
    edit,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId?: string;
    onlyWithError: boolean;
    edit: { q?: string; a?: string; chunkIndex?: number };
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return 0;
    }

    let normalizedTaskId: string | undefined;
    if (taskId !== undefined) {
      const parsed = this.tryNormalizeId(taskId);
      if (parsed === null) return 0;
      normalizedTaskId = parsed;
    }

    let query = executor
      .updateTable(DatasetDataTableName)
      .set({
        ...omitUndefinedFields({
          q: edit.q !== undefined ? sqlOceanBaseUtf8Bin(edit.q) : undefined,
          a: edit.a !== undefined ? sqlOceanBaseUtf8Bin(edit.a) : undefined,
          chunk_index: edit.chunkIndex
        }),
        index_error: null,
        index_error_msg: null
      })
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where(exactStatusInSql('index_status', DOCUMENT_TRAINING_STATUSES));
    if (normalizedTaskId !== undefined) {
      query = query.where('_id', '=', normalizedTaskId);
    }
    if (onlyWithError) {
      query = query.where('index_error', '=', 1);
    }

    const res = await query.executeTakeFirst();
    return Number(res?.numChangedRows ?? res?.numUpdatedRows ?? 0n);
  }

  async retryFailedTrainingItems({
    teamId,
    datasetId,
    collectionId,
    taskId,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId?: string;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null
    ) {
      return 0;
    }

    let normalizedTaskId: string | undefined;
    if (taskId !== undefined) {
      const parsed = this.tryNormalizeId(taskId);
      if (parsed === null) return 0;
      normalizedTaskId = parsed;
    }

    let query = executor
      .updateTable(DatasetDataTableName)
      .set({
        index_status: sql<string>`CASE
          WHEN ${sqlIndexedBinaryEq('index_status', DatasetDataIndexStatusEnum.rebuildIndexFailed)} THEN ${DatasetDataIndexStageEnum.rebuildIndexPending}
          WHEN ${sqlIndexedBinaryEq('index_status', DatasetDataIndexStatusEnum.rebuildSynonymFailed)} THEN ${DatasetDataIndexStageEnum.rebuildSynonymPending}
          ELSE ${sql.ref('index_status')}
        END`,
        index_status_is_null: 0,
        index_error: null,
        index_error_msg: null
      })
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where((eb) =>
        eb.or([
          eb.and([
            exactStatusInSql('index_status', DOCUMENT_WORK_STATUSES),
            eb('index_error', '=', 1)
          ]),
          exactStatusInSql('index_status', REBUILD_FAILED_STATUSES)
        ])
      );
    if (normalizedTaskId !== undefined) {
      query = query.where('_id', '=', normalizedTaskId);
    }

    const res = await query.executeTakeFirst();
    return Number(res?.numChangedRows ?? res?.numUpdatedRows ?? 0n);
  }

  async markCancelledInitialTrainingError({
    teamId,
    datasetId,
    collectionId,
    id,
    errorMsg,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    errorMsg: string;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    const normalizedId = this.tryNormalizeId(id);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null ||
      normalizedId === null
    ) {
      return 0;
    }

    const res = await executor
      .updateTable(DatasetDataTableName)
      .set({
        index_status: DatasetDataIndexStatusEnum.error,
        index_status_is_null: 0,
        index_error_msg: sqlOceanBaseUtf8Bin(errorMsg),
        index_error: null
      })
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('collection_id', '=', normalizedCollectionId)
      .where('_id', '=', normalizedId)
      .where(exactStatusInSql('index_status', TRAINING_TASK_STATUSES))
      .executeTakeFirst();
    return Number(res?.numChangedRows ?? res?.numUpdatedRows ?? 0n);
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateDatasetDataWriteInput[];
  } & DbWriteOptions): Promise<DatasetDataDTO[]> {
    const writeTx = this.prepareWriteTx(tx);
    if (items.length === 0) {
      return [];
    }

    const now = new Date();
    const parentRows: InsertObject<DatasetDataDatabase, typeof DatasetDataTableName>[] = [];
    const childRows: InsertObject<DatasetDataDatabase, typeof DatasetDataIndexTableName>[] = [];
    const dtoInputs: Array<Record<string, unknown>> = [];

    // 对齐 Mongo/Mongoose 默认 `minimize: true` 语义：仅在 createMany 创建路径递归裁剪空普通对象与 undefined 键，
    // 对象属性裁空后省略、数组内裁空对象仍占原位保留为 `{}`，并保留空数组与 null；
    // 数组内显式 undefined（及空位）在创建即时返回 DTO 中保持 undefined 以对齐 Mongoose 水合结果，
    // 写库时经 JSON.stringify 自动落为 null，与 Mongo 后续 findById 读回一致。同一结果用于写库与返回 DTO。
    // 注意：此处用 `Array.from` 将稀疏数组空位补为显式 `undefined`，不可直接换成保留空位的 `minimizeOceanBasePlainObjectForCreate`。
    const minimizeCreateJsonObject = (
      value: Record<string, unknown>
    ): Record<string, unknown> | undefined => {
      const normalize = (entry: unknown): unknown => {
        if (Array.isArray(entry)) {
          return Array.from(entry, (item) => {
            const normalized = normalize(item);
            if (normalized !== undefined) return normalized;
            return isOceanBasePlainObject(item) ? {} : undefined;
          });
        }
        if (!isOceanBasePlainObject(entry)) return entry;
        const next: Record<string, unknown> = {};
        let hasKeys = false;
        for (const [key, child] of Object.entries(entry)) {
          const normalized = normalize(child);
          if (normalized === undefined) continue;
          next[key] = normalized;
          hasKeys = true;
        }
        return hasKeys ? next : undefined;
      };
      return normalize(value) as Record<string, unknown> | undefined;
    };

    for (const item of items) {
      const parsed = CreateDatasetDataWriteSchema.parse(item);
      const id = this.normalizeId(parsed._id ?? createEntityId());
      const teamId = this.normalizeId(parsed.teamId);
      const tmbId = this.normalizeId(parsed.tmbId);
      const datasetId = this.normalizeId(parsed.datasetId);
      const collectionId = this.normalizeId(parsed.collectionId);
      const indexes = (parsed.indexes ?? []).map((idx) => ({
        type: idx.type ?? 'custom',
        dataId: idx.dataId,
        text: idx.text
      }));
      const createTime = parsed.createTime ?? now;
      const updateTime = parsed.updateTime ?? now;
      const q = parsed.q ?? '';
      const chunkIndex = parsed.chunkIndex ?? 0;
      // 仅新建路径对齐 Mongo Schema 默认空数组；历史行 history IS NULL 读回语义仍为 undefined。
      const history = parsed.history ?? [];
      const imageDescMap =
        parsed.imageDescMap !== undefined
          ? minimizeCreateJsonObject(parsed.imageDescMap)
          : undefined;
      const metadata =
        parsed.metadata !== undefined ? minimizeCreateJsonObject(parsed.metadata) : undefined;

      parentRows.push({
        _id: id,
        team_id: teamId,
        tmb_id: tmbId,
        dataset_id: datasetId,
        collection_id: collectionId,
        q: sqlOceanBaseUtf8Bin(q),
        a: sqlOceanBaseNullableUtf8Bin(parsed.a),
        image_id: sqlOceanBaseNullableUtf8Bin(parsed.imageId),
        image_desc_map: sqlOceanBaseNullableJson(imageDescMap),
        metadata: sqlOceanBaseNullableJson(metadata),
        history: sqlOceanBaseJson(history),
        oldest_history_time: computeOldestHistoryTime(history),
        draft_indexes: sqlOceanBaseNullableJson(parsed.draftIndexes),
        create_time: createTime,
        update_time: updateTime,
        update_time_is_null: 0,
        chunk_index: chunkIndex,
        index_status: parsed.indexStatus ?? null,
        index_status_is_null: 0,
        indexes_state: DATASET_DATA_INDEXES_STATE.array,
        index_error: parsed.indexError !== undefined ? (parsed.indexError ? 1 : 0) : null,
        index_error_msg: sqlOceanBaseNullableUtf8Bin(parsed.indexErrorMsg),
        training_index_size: parsed.trainingIndexSize ?? null,
        synonym_version: parsed.synonymVersion ?? null,
        synonym_rebuilding_version: parsed.synonymRebuildingVersion ?? null
      });

      if (indexes.length > 0) {
        childRows.push(
          ...this.buildChildRows({ parentId: id, teamId, datasetId, collectionId, indexes })
        );
      }

      dtoInputs.push({
        _id: id,
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q,
        a: parsed.a,
        imageId: parsed.imageId,
        imageDescMap,
        metadata,
        history,
        indexes,
        draftIndexes: parsed.draftIndexes,
        createTime,
        updateTime,
        chunkIndex,
        indexStatus: parsed.indexStatus,
        indexError: parsed.indexError,
        indexErrorMsg: parsed.indexErrorMsg,
        trainingIndexSize: parsed.trainingIndexSize,
        synonymVersion: parsed.synonymVersion,
        synonymRebuildingVersion: parsed.synonymRebuildingVersion
      });
    }

    await writeTx.run(async (_exec, activeTx) => {
      await this.insertChunked({ rows: parentRows, tx: activeTx });
      if (childRows.length > 0) {
        await this.insertChunked({
          table: DatasetDataIndexTableName,
          rows: childRows,
          tx: activeTx
        });
      }
    });

    return this.parseList(dtoInputs);
  }

  async updateContentAndIndexes({
    id,
    q,
    a,
    indexes,
    metadata,
    imageDescMap,
    history,
    expectedVectorIds,
    expectedUpdateTime,
    expectedIndexStatus,
    expectedIndexErrorMode,
    synonymVersion,
    clearSynonymRebuildingVersion = false,
    updateTime,
    tx
  }: {
    id: string;
    q: string;
    a: string;
    indexes: readonly DatasetDataIndexItemWriteInput[];
    metadata?: Record<string, unknown>;
    imageDescMap?: Record<string, string>;
    history?: readonly DatasetDataHistoryWriteInput[];
    expectedVectorIds?: readonly string[];
    expectedUpdateTime?: Date | null;
    expectedIndexStatus?: string;
    expectedIndexErrorMode?: 'error' | 'notError';
    synonymVersion?: number;
    clearSynonymRebuildingVersion?: boolean;
    updateTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return 0;

    const parsedIndexes = indexes.map((item) => {
      const parsed = DatasetDataIndexItemWriteSchema.parse(item);
      return { type: parsed.type ?? 'custom', dataId: parsed.dataId, text: parsed.text };
    });
    const parsedHistory = history?.map((entry) => DatasetDataHistoryWriteSchema.parse(entry));
    const validatedExpectedUpdateTime =
      expectedUpdateTime === undefined
        ? undefined
        : expectedUpdateTime === null
          ? null
          : PersistedDateSchema.parse(expectedUpdateTime);
    // Mongo/BSON 更新写入时会把对象内值为 undefined 的键落为 null，而 JSON.stringify 会省略该键；
    // 仅在该更新写入边界递归归一 metadata 嵌套值（保留显式 null、空数组与空对象），与 Mongo findById 读回对齐。
    const normalizeUpdatedMetadata = (value: unknown): unknown => {
      if (Array.isArray(value)) {
        return value.map((entry) => (entry === undefined ? null : normalizeUpdatedMetadata(entry)));
      }
      if (!isOceanBasePlainObject(value)) return value;
      const normalized: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        normalized[key] = entry === undefined ? null : normalizeUpdatedMetadata(entry);
      }
      return normalized;
    };
    const normalizedMetadata =
      metadata !== undefined ? normalizeUpdatedMetadata(metadata) : undefined;

    return writeTx.run(async (exec, activeTx) => {
      const locked = await this.lockParentAndIndexes(exec, normalizedId);
      if (locked === null) return 0;
      const { parent, indexes: existingIndexes } = locked;

      if (
        expectedVectorIds !== undefined &&
        !this.checkIndexSnapshotMatches(existingIndexes, expectedVectorIds)
      ) {
        return 0;
      }
      if (
        validatedExpectedUpdateTime !== undefined &&
        !matchesExpectedUpdateTime(parent.update_time, validatedExpectedUpdateTime)
      ) {
        return 0;
      }
      if (expectedIndexStatus !== undefined && parent.index_status !== expectedIndexStatus) {
        return 0;
      }
      if (expectedIndexErrorMode === 'error' && parent.index_error !== 1) {
        return 0;
      }
      if (expectedIndexErrorMode === 'notError' && parent.index_error === 1) {
        return 0;
      }

      const nextUpdateTime = updateTime ?? new Date();
      const updatePayload: UpdateObject<DatasetDataDatabase, typeof DatasetDataTableName> = {
        q: sqlOceanBaseUtf8Bin(q),
        a: sqlOceanBaseUtf8Bin(a),
        update_time: nextUpdateTime,
        update_time_is_null: 0,
        draft_indexes: null,
        index_status: null,
        index_status_is_null: 0,
        indexes_state: DATASET_DATA_INDEXES_STATE.array,
        index_error: null,
        training_index_size: null,
        index_error_msg: null,
        ...(parsedHistory !== undefined
          ? {
              history: sqlOceanBaseJson(parsedHistory),
              oldest_history_time: computeOldestHistoryTime(parsedHistory)
            }
          : {}),
        ...(normalizedMetadata !== undefined
          ? { metadata: sqlOceanBaseJson(normalizedMetadata) }
          : {}),
        ...(imageDescMap !== undefined ? { image_desc_map: sqlOceanBaseJson(imageDescMap) } : {}),
        ...(synonymVersion !== undefined ? { synonym_version: synonymVersion } : {}),
        ...(clearSynonymRebuildingVersion ? { synonym_rebuilding_version: null } : {})
      };

      await exec
        .updateTable(DatasetDataTableName)
        .set(updatePayload)
        .where('_id', '=', normalizedId)
        .executeTakeFirst();
      await this.replaceChildIndexes({
        executor: exec,
        activeTx,
        parentId: normalizedId,
        teamId: parent.team_id,
        datasetId: parent.dataset_id,
        collectionId: parent.collection_id,
        existing: existingIndexes,
        next: parsedIndexes
      });
      // 对齐 Mongo matchedCount 语义（与 updateRebuiltIndexes 一致）：已加行锁且前置条件全部命中即返回 1。
      return 1;
    });
  }

  async updateRebuiltIndexes({
    id,
    expectedVectorIds,
    expectedUpdateTime,
    indexes,
    updateTime,
    synonymVersion,
    clearSynonymRebuildingVersion = false,
    tx
  }: {
    id: string;
    expectedVectorIds?: readonly string[];
    expectedUpdateTime: Date | null;
    indexes: readonly DatasetDataIndexItemWriteInput[];
    updateTime?: Date;
    synonymVersion?: number;
    clearSynonymRebuildingVersion?: boolean;
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return 0;

    const parsedIndexes = indexes.map((item) => {
      const parsed = DatasetDataIndexItemWriteSchema.parse(item);
      return { type: parsed.type ?? 'custom', dataId: parsed.dataId, text: parsed.text };
    });
    const validatedExpectedUpdateTime =
      expectedUpdateTime === null ? null : PersistedDateSchema.parse(expectedUpdateTime);

    return writeTx.run(async (exec, activeTx) => {
      const locked = await this.lockParentAndIndexes(exec, normalizedId);
      if (locked === null) return 0;
      const { parent, indexes: existingIndexes } = locked;

      if (
        expectedVectorIds !== undefined &&
        !this.checkIndexSnapshotMatches(existingIndexes, expectedVectorIds)
      ) {
        return 0;
      }
      if (!matchesExpectedUpdateTime(parent.update_time, validatedExpectedUpdateTime)) {
        return 0;
      }

      const updatePayload: UpdateObject<DatasetDataDatabase, typeof DatasetDataTableName> = {
        index_status: null,
        index_status_is_null: 0,
        indexes_state: DATASET_DATA_INDEXES_STATE.array,
        index_error: null,
        training_index_size: null,
        index_error_msg: null,
        ...(updateTime !== undefined ? { update_time: updateTime, update_time_is_null: 0 } : {}),
        ...(synonymVersion !== undefined ? { synonym_version: synonymVersion } : {}),
        ...(clearSynonymRebuildingVersion ? { synonym_rebuilding_version: null } : {})
      };

      await exec
        .updateTable(DatasetDataTableName)
        .set(updatePayload)
        .where('_id', '=', normalizedId)
        .executeTakeFirst();
      await this.replaceChildIndexes({
        executor: exec,
        activeTx,
        parentId: normalizedId,
        teamId: parent.team_id,
        datasetId: parent.dataset_id,
        collectionId: parent.collection_id,
        existing: existingIndexes,
        next: parsedIndexes
      });
      // 对齐 Mongo updateRebuiltIndexes 的 matchedCount 语义：命中即返回 1。
      return 1;
    });
  }

  async updateSystemIndexesAndContent({
    id,
    q,
    a,
    history,
    replaceAllIndexes,
    nextIndexes,
    expectedVectorIds,
    expectedUpdateTime,
    expectedIndexStatus,
    requireIndexError = false,
    synonymVersion,
    clearSynonymRebuildingVersion = false,
    updateTime,
    tx
  }: {
    id: string;
    q: string;
    a: string;
    history?: readonly DatasetDataHistoryWriteInput[];
    replaceAllIndexes: boolean;
    nextIndexes: readonly DatasetDataIndexItemWriteInput[];
    expectedVectorIds?: readonly string[];
    expectedUpdateTime?: Date | null;
    expectedIndexStatus?: string;
    requireIndexError?: boolean;
    synonymVersion?: number;
    clearSynonymRebuildingVersion?: boolean;
    updateTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return 0;

    const parsedNextIndexes = nextIndexes.map((item) => {
      const parsed = DatasetDataIndexItemWriteSchema.parse(item);
      return { type: parsed.type ?? 'custom', dataId: parsed.dataId, text: parsed.text };
    });
    const parsedHistory = history?.map((entry) => DatasetDataHistoryWriteSchema.parse(entry));
    const validatedExpectedUpdateTime =
      expectedUpdateTime === undefined
        ? undefined
        : expectedUpdateTime === null
          ? null
          : PersistedDateSchema.parse(expectedUpdateTime);

    return writeTx.run(async (exec, activeTx) => {
      const locked = await this.lockParentAndIndexes(exec, normalizedId);
      if (locked === null) return 0;
      const { parent, indexes: existingIndexes } = locked;

      if (
        expectedVectorIds !== undefined &&
        !this.checkIndexSnapshotMatches(existingIndexes, expectedVectorIds, !replaceAllIndexes)
      ) {
        return 0;
      }
      if (
        validatedExpectedUpdateTime !== undefined &&
        !matchesExpectedUpdateTime(parent.update_time, validatedExpectedUpdateTime)
      ) {
        return 0;
      }
      if (expectedIndexStatus !== undefined && parent.index_status !== expectedIndexStatus) {
        return 0;
      }
      if (requireIndexError && parent.index_error !== 1) {
        return 0;
      }

      const finalIndexes = replaceAllIndexes
        ? parsedNextIndexes
        : [
            ...existingIndexes
              .filter((row) => !SYSTEM_INDEX_TYPE_SET.has(row.index_type))
              .map((row) => ({
                type: row.index_type,
                dataId: parseOceanBaseUtf8Binary(row.vector_id),
                text: row.index_text
              })),
            ...parsedNextIndexes
          ];

      await exec
        .updateTable(DatasetDataTableName)
        .set({
          q: sqlOceanBaseUtf8Bin(q),
          a: sqlOceanBaseUtf8Bin(a),
          update_time: updateTime ?? new Date(),
          update_time_is_null: 0,
          draft_indexes: null,
          index_status: null,
          index_status_is_null: 0,
          indexes_state: DATASET_DATA_INDEXES_STATE.array,
          index_error: null,
          training_index_size: null,
          index_error_msg: null,
          ...(parsedHistory !== undefined
            ? {
                history: sqlOceanBaseJson(parsedHistory),
                oldest_history_time: computeOldestHistoryTime(parsedHistory)
              }
            : {}),
          ...(synonymVersion !== undefined ? { synonym_version: synonymVersion } : {}),
          ...(clearSynonymRebuildingVersion ? { synonym_rebuilding_version: null } : {})
        })
        .where('_id', '=', normalizedId)
        .executeTakeFirst();
      await this.replaceChildIndexes({
        executor: exec,
        activeTx,
        parentId: normalizedId,
        teamId: parent.team_id,
        datasetId: parent.dataset_id,
        collectionId: parent.collection_id,
        existing: existingIndexes,
        next: finalIndexes
      });
      // 对齐 Mongo matchedCount 语义（与 updateRebuiltIndexes 一致）：已加行锁且前置条件全部命中即返回 1。
      return 1;
    });
  }

  async replaceCustomIndex({
    id,
    oldVectorId,
    newIndex,
    expectedUpdateTime,
    updateTime,
    tx
  }: {
    id: string;
    oldVectorId: string;
    newIndex: DatasetDataIndexItemWriteInput;
    expectedUpdateTime?: Date | null;
    updateTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return 0;

    const parsedIndex = DatasetDataIndexItemWriteSchema.parse(newIndex);
    const nextEntry = {
      type: parsedIndex.type ?? 'custom',
      dataId: parsedIndex.dataId,
      text: parsedIndex.text
    };
    const validatedExpectedUpdateTime =
      expectedUpdateTime === undefined
        ? undefined
        : expectedUpdateTime === null
          ? null
          : PersistedDateSchema.parse(expectedUpdateTime);

    return writeTx.run(async (exec) => {
      const locked = await this.lockParentAndIndexes(exec, normalizedId);
      if (locked === null) return 0;
      const { parent, indexes: existingIndexes } = locked;

      if (
        validatedExpectedUpdateTime !== undefined &&
        !matchesExpectedUpdateTime(parent.update_time, validatedExpectedUpdateTime)
      ) {
        return 0;
      }

      const match = existingIndexes.find(
        (row) => parseOceanBaseUtf8Binary(row.vector_id) === oldVectorId
      );
      if (match === undefined) {
        return 0;
      }

      await exec
        .updateTable(DatasetDataIndexTableName)
        .set({
          index_type: nextEntry.type,
          vector_id: Buffer.from(nextEntry.dataId, 'utf8'),
          index_text: sqlOceanBaseUtf8Bin(nextEntry.text)
        })
        .where('dataset_data_id', '=', normalizedId)
        .where('seq', '=', match.seq)
        .executeTakeFirst();
      await exec
        .updateTable(DatasetDataTableName)
        .set({ update_time: updateTime ?? new Date(), update_time_is_null: 0 })
        .where('_id', '=', normalizedId)
        .executeTakeFirst();
      // 对齐 Mongo matchedCount 语义（与 updateRebuiltIndexes 一致）：父行已加锁且目标向量与前置条件全部命中即返回 1。
      return 1;
    });
  }

  async prependCustomIndex({
    id,
    newIndex,
    expectedUpdateTime,
    updateTime,
    tx
  }: {
    id: string;
    newIndex: DatasetDataIndexItemWriteInput;
    expectedUpdateTime?: Date | null;
    updateTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return 0;

    const parsedIndex = DatasetDataIndexItemWriteSchema.parse(newIndex);
    const nextEntry = {
      type: parsedIndex.type ?? 'custom',
      dataId: parsedIndex.dataId,
      text: parsedIndex.text
    };
    const validatedExpectedUpdateTime =
      expectedUpdateTime === undefined
        ? undefined
        : expectedUpdateTime === null
          ? null
          : PersistedDateSchema.parse(expectedUpdateTime);

    return writeTx.run(async (exec, activeTx) => {
      const locked = await this.lockParentAndIndexes(exec, normalizedId);
      if (locked === null) return 0;
      const { parent, indexes: existingIndexes } = locked;

      if (
        validatedExpectedUpdateTime !== undefined &&
        !matchesExpectedUpdateTime(parent.update_time, validatedExpectedUpdateTime)
      ) {
        return 0;
      }
      // 对齐 Mongo $push：允许历史缺失字段晋升为数组，显式 null 拒绝且零写入。
      if (parent.indexes_state === DATASET_DATA_INDEXES_STATE.null) {
        throw new DbError({
          code: 'DB_OPERATION_FAILED',
          message: "The field 'indexes' must be an array but is of type null"
        });
      }

      const nextIndexes = [
        nextEntry,
        ...existingIndexes.map((row) => ({
          type: row.index_type,
          dataId: parseOceanBaseUtf8Binary(row.vector_id),
          text: row.index_text
        }))
      ];
      await this.replaceChildIndexes({
        executor: exec,
        activeTx,
        parentId: normalizedId,
        teamId: parent.team_id,
        datasetId: parent.dataset_id,
        collectionId: parent.collection_id,
        existing: existingIndexes,
        next: nextIndexes
      });
      await exec
        .updateTable(DatasetDataTableName)
        .set({
          update_time: updateTime ?? new Date(),
          update_time_is_null: 0,
          indexes_state: DATASET_DATA_INDEXES_STATE.array
        })
        .where('_id', '=', normalizedId)
        .executeTakeFirst();
      return 1;
    });
  }

  async removeCustomIndex({
    id,
    vectorId,
    updateTime,
    tx
  }: {
    id: string;
    vectorId: string;
    updateTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return 0;

    return writeTx.run(async (exec, activeTx) => {
      const locked = await this.lockParentAndIndexes(exec, normalizedId);
      if (locked === null) return 0;
      const { parent, indexes: existingIndexes } = locked;
      // 对齐 Mongo indexes: { $type: 'array' } 守卫：历史缺失或 null 脏行不改时间并返回 0。
      if (parent.indexes_state !== DATASET_DATA_INDEXES_STATE.array) {
        return 0;
      }

      const nextUpdateTime = updateTime ?? new Date();
      const remaining = existingIndexes.filter(
        (row) => parseOceanBaseUtf8Binary(row.vector_id) !== vectorId
      );
      const indexesChanged = remaining.length !== existingIndexes.length;
      const timeChanged =
        parent.update_time_is_null === 1 ||
        parent.update_time === null ||
        parent.update_time.getTime() !== nextUpdateTime.getTime();

      if (indexesChanged) {
        await this.replaceChildIndexes({
          executor: exec,
          activeTx,
          parentId: normalizedId,
          teamId: parent.team_id,
          datasetId: parent.dataset_id,
          collectionId: parent.collection_id,
          existing: existingIndexes,
          next: remaining.map((row) => ({
            type: row.index_type,
            dataId: parseOceanBaseUtf8Binary(row.vector_id),
            text: row.index_text
          }))
        });
      }
      if (timeChanged) {
        await exec
          .updateTable(DatasetDataTableName)
          .set({ update_time: nextUpdateTime, update_time_is_null: 0 })
          .where('_id', '=', normalizedId)
          .executeTakeFirst();
      }
      // 对齐 Mongo $pull + $set 的 modifiedCount：数组有效时，即使未命中向量，只要更新时间变化仍返回 1。
      return indexesChanged || timeChanged ? 1 : 0;
    });
  }

  async deleteById({ id, tx }: { id: string } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return 0;

    return writeTx.run(async (exec) => {
      // 先删父表再删子表，与 lockParentAndIndexes 保持父→子锁序，防止 0 子行竞态留孤儿及 AB-BA 死锁。
      const res = await exec
        .deleteFrom(DatasetDataTableName)
        .where('_id', '=', normalizedId)
        .executeTakeFirst();
      await exec
        .deleteFrom(DatasetDataIndexTableName)
        .where('dataset_data_id', '=', normalizedId)
        .execute();
      return Number(res?.numDeletedRows ?? 0n);
    });
  }

  async deleteByIds({
    teamId,
    datasetId,
    collectionId,
    ids,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    ids: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const normalizedCollectionId = this.tryNormalizeId(collectionId);
    const validIds = toUniqueEntityIds(ids);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      normalizedCollectionId === null ||
      validIds.length === 0
    ) {
      return 0;
    }

    return writeTx.run(async (exec) => {
      let deletedTotal = 0;
      for (const idChunk of this.chunkBatch(validIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        // 先删父表再删子表，与 lockParentAndIndexes 保持父→子锁序，防止 0 子行竞态留孤儿及 AB-BA 死锁。
        const res = await exec
          .deleteFrom(DatasetDataTableName)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('collection_id', '=', normalizedCollectionId)
          .where('_id', 'in', idChunk)
          .executeTakeFirst();
        await exec
          .deleteFrom(DatasetDataIndexTableName)
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', '=', normalizedDatasetId)
          .where('collection_id', '=', normalizedCollectionId)
          .where('dataset_data_id', 'in', idChunk)
          .execute();
        deletedTotal += Number(res?.numDeletedRows ?? 0n);
      }
      return deletedTotal;
    });
  }

  async deleteByScope({
    scope,
    tx
  }: Parameters<DatasetDataRepository['deleteByScope']>[0]): Promise<number> {
    // 须先执行会话与方言校验，避免非法入参掩盖混库事务错误。
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId =
      scope.teamId !== undefined ? this.tryNormalizeId(scope.teamId) : undefined;
    if (scope.teamId !== undefined && normalizedTeamId === null) {
      return 0;
    }
    const datasetIds = resolveEntityIdScope({
      singleId: scope.datasetId,
      multiIds: scope.datasetIds
    });
    if (datasetIds === null) {
      return 0;
    }
    const collectionIds = resolveEntityIdScope({
      singleId: scope.collectionId,
      multiIds: scope.collectionIds
    });
    if (collectionIds === null) {
      return 0;
    }
    if (normalizedTeamId === undefined && datasetIds === undefined && collectionIds === undefined) {
      return 0;
    }
    // 按作用域固定命中既有前缀索引，避免大集合下 CBO 对多行 DELETE 退化为 TABLE FULL SCAN；不新增同构索引。
    const hasTeam = normalizedTeamId !== undefined;
    const hasDataset = datasetIds !== undefined;
    const hasCollection = collectionIds !== undefined;
    const [parentScopeIndex, childScopeIndex] =
      hasTeam && hasDataset
        ? ['fg_dd_ds_col_id', 'fg_ddi_scope_doc_vec']
        : hasDataset && hasCollection
          ? ['fg_dd_dataset_col', 'fg_ddi_dataset_col']
          : hasCollection
            ? ['fg_dd_col_id', 'fg_ddi_col_id']
            : hasDataset
              ? ['fg_dd_dataset_col', 'fg_ddi_dataset_col']
              : ['fg_dd_team_ds_id', 'fg_ddi_scope_doc_vec'];

    return writeTx.run(async (exec) => {
      const datasetChunks =
        datasetIds === undefined
          ? [undefined]
          : this.chunkBatch(datasetIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE);
      const collectionChunks =
        collectionIds === undefined
          ? [undefined]
          : this.chunkBatch(collectionIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE);
      const buildScopedDelete = (
        table: typeof DatasetDataTableName | typeof DatasetDataIndexTableName,
        indexName: string,
        datasetChunk: readonly string[] | undefined,
        collectionChunk: readonly string[] | undefined
      ) => {
        const conditions: RawBuilder<unknown>[] = [];
        if (normalizedTeamId !== undefined) {
          conditions.push(sql`${sql.ref('team_id')} = ${normalizedTeamId}`);
        }
        if (datasetChunk !== undefined) {
          conditions.push(
            datasetChunk.length === 1
              ? sql`${sql.ref('dataset_id')} = ${datasetChunk[0]!}`
              : sql`${sql.ref('dataset_id')} IN (${sql.join(datasetChunk)})`
          );
        }
        if (collectionChunk !== undefined) {
          conditions.push(
            collectionChunk.length === 1
              ? sql`${sql.ref('collection_id')} = ${collectionChunk[0]!}`
              : sql`${sql.ref('collection_id')} IN (${sql.join(collectionChunk)})`
          );
        }
        return sql`DELETE FROM ${sql.ref(table)} USE INDEX (${sql.ref(indexName)}) WHERE ${sql.join(
          conditions,
          sql` AND `
        )}`;
      };
      let deletedTotal = 0;
      for (const datasetChunk of datasetChunks) {
        for (const collectionChunk of collectionChunks) {
          // 先删父表再删子表，与 lockParentAndIndexes 保持父→子锁序，防止 0 子行竞态留孤儿及 AB-BA 死锁。
          const res = await buildScopedDelete(
            DatasetDataTableName,
            parentScopeIndex,
            datasetChunk,
            collectionChunk
          ).execute(exec);
          await buildScopedDelete(
            DatasetDataIndexTableName,
            childScopeIndex,
            datasetChunk,
            collectionChunk
          ).execute(exec);
          deletedTotal += Number(res.numAffectedRows ?? 0n);
        }
      }
      return deletedTotal;
    });
  }
}
