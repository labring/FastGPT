import { sql, type RawBuilder, type SelectQueryBuilder, type SqlBool } from 'kysely';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum,
  trainingModeRankMap
} from '@fastgpt/global/core/dataset/constants';
import { datasetTrainingPausedStatuses } from '@fastgpt/global/core/dataset/type';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum
} from '@fastgpt/global/core/dataset/data/constants';
import {
  datasetDataDocumentWorkStatuses,
  datasetDataRebuildFailedStatuses,
  datasetDataRebuildIndexProcessingStatuses,
  datasetDataRebuildSynonymProcessingStatuses
} from '@fastgpt/global/core/dataset/data/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { DbError } from '../../../errors';
import {
  chunkOceanBaseByParamBudget,
  compareOceanBaseUtf8,
  decodeOceanBaseThreeStateJson,
  mergeSortedPartitionWindow,
  OceanBaseRepositoryBase,
  parseOceanBaseIntegerColumn,
  parseOceanBaseJsonColumn,
  parseOceanBaseTinyIntBoolean,
  sqlBinaryEq,
  sqlBinaryIn,
  sqlBinaryNotEquals,
  sqlIndexedBinaryEq,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import {
  clampQueryLimit,
  clampQueryOffset,
  isQueryOffsetOutOfRange,
  resolveEntityIdScope
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import {
  DatasetTrainingErrorCollectionReadSchema,
  DatasetTrainingErrorItemReadSchema,
  MAX_DATASET_TRAINING_ERROR_PAGE_LIMIT,
  type DatasetTrainingErrorCollectionPage,
  type DatasetTrainingErrorCollectionPageInput,
  type DatasetTrainingErrorItemDTO,
  type DatasetTrainingErrorPageInput,
  type DatasetTrainingErrorRepository,
  type DatasetTrainingErrorScope
} from '../repo.type';

const DATASET_COLLECTIONS_TABLE = 'dataset_collections' as const;
const DATASET_QA_TRAININGS_TABLE = 'dataset_qa_trainings' as const;
const DATASET_DATAS_TABLE = 'dataset_datas' as const;
const DATASET_DATA_INDEXES_TABLE = 'dataset_data_indexes' as const;

// 与 datasetData/oceanbase/table.ts 的 DATASET_DATA_INDEXES_STATE.array 保持一致（避免跨私有边界导入）。
const DATASET_DATA_INDEXES_STATE_ARRAY = 2;
const INLINE_DELETING_ID_THRESHOLD = 400;
const PAUSED_COLLECTION_SCAN_BATCH_SIZE = 500;
const HAS_ERRORS_SCAN_BATCH_SIZE = 100;
const COLLECTION_GROUP_BATCH_SIZE = 200;
const ITEM_MERGE_DEFAULT_BATCH_SIZE = 64;
const ITEM_MERGE_MAX_BATCH_SIZE = 200;
const QUERY_FIXED_PARAM_BUFFER = 64;
const PAUSED_QUERY_FIXED_PARAM_BUFFER = 64;

const EPOCH = new Date(0);
const BLOCKED_LOCK_TIME = new Date('2050-01-01');
const PAUSED_TRAINING_STATUSES = [...datasetTrainingPausedStatuses];
const PAUSED_TRAINING_STATUS_SET = new Set<string>(PAUSED_TRAINING_STATUSES);
const DATA_DOCUMENT_WORK_STATUSES = [...datasetDataDocumentWorkStatuses];
const DATA_REBUILD_FAILED_STATUSES = [...datasetDataRebuildFailedStatuses];
const DATA_REBUILD_FAILED_STATUS_SET = new Set<string>(DATA_REBUILD_FAILED_STATUSES);
const DATA_REBUILD_INDEX_STATUS_SET = new Set<string>([
  ...datasetDataRebuildIndexProcessingStatuses,
  DatasetDataIndexStatusEnum.rebuildIndexFailed
]);
const DATA_REBUILD_SYNONYM_STATUS_SET = new Set<string>([
  ...datasetDataRebuildSynonymProcessingStatuses,
  DatasetDataIndexStatusEnum.rebuildSynonymFailed
]);

type DatasetCollectionViewRow = {
  _id: string;
  team_id: string;
  tmb_id: string;
  dataset_id: string;
  name: string;
  type: string;
  file_id: string | null;
  raw_link: string | null;
  external_file_id: string | null;
  external_file_url: string | null;
  api_file_id: string | null;
  delete_time: Date | null;
  training_status: string | null;
  training_parse_status: string | null;
  training_json: unknown;
};

type DatasetQaTrainingViewRow = {
  _id: string;
  team_id: string;
  tmb_id: string;
  dataset_id: string;
  collection_id: string;
  q: string | null;
  chunk_index: number | null;
  data_metadata: unknown;
  status: string | null;
  error_msg: string | null;
};

type DatasetDataViewRow = {
  _id: string;
  team_id: string;
  tmb_id: string;
  dataset_id: string;
  collection_id: string;
  q: string | null;
  a: string | null;
  image_id: string | null;
  image_desc_map: unknown;
  metadata: unknown;
  draft_indexes: unknown;
  chunk_index: number | null;
  index_status: string | null;
  index_error: number | null;
  index_error_msg: string | null;
  indexes_state: number;
  training_index_size: number | null;
};

type DatasetDataIndexViewRow = {
  dataset_data_id: string;
  seq: number;
  index_type: string;
  index_text: string;
};

type DatasetTrainingErrorDatabase = {
  dataset_collections: DatasetCollectionViewRow;
  dataset_qa_trainings: DatasetQaTrainingViewRow;
  dataset_datas: DatasetDataViewRow;
  dataset_data_indexes: DatasetDataIndexViewRow;
};

type QueryExecutor = ReturnType<OceanBaseDatasetTrainingErrorRepository['readDb']>;

type ResolvedScope = {
  teamId: string;
  datasetId: string;
  collectionIds?: string[];
};

type PausedCollections = {
  deletingIds: string[];
  deletingIdSet: Set<string>;
  pausedIds: string[];
  pausedIdSet: Set<string>;
  statusById: Map<string, string>;
};

type DeletingFilterContext = {
  inlineDeletingIds?: string[];
  useNotExistsDeleting: boolean;
};

type ErrorSource = 'parse' | 'qa' | 'chunk';

type TrainingErrorSummaryItem = {
  source: ErrorSource;
  _id: string;
  collectionId: string;
  mode: string | null;
  modeRank: number;
  chunkIndex: number;
};

type CollectionCountRow = {
  collectionId: string;
  count: number;
};

type RankBucket = 0 | 1 | 2 | 3 | 4 | 5;

type BucketCountMap = Record<RankBucket, number>;

type RankPartitionDescriptor =
  | {
      kind: 'parse_error' | 'parse_paused';
      colChunk?: string[];
    }
  | {
      kind: 'qa_error';
      colChunk?: string[];
    }
  | {
      kind: 'qa_paused';
      pausedChunk: string[];
    }
  | {
      kind: 'chunk_error';
      colChunk?: string[];
      statuses: string[];
    }
  | {
      kind: 'chunk_rebuild_failed';
      colChunk?: string[];
    }
  | {
      kind: 'chunk_paused';
      pausedChunk: string[];
      statuses: string[];
    };

type BucketPartitionState = {
  count: number;
  partition: RankPartitionDescriptor;
};

type ChunkRankBuckets = {
  r1: number;
  r3: number;
  r4: number;
  r5: number;
};

const resolveDataMode = (indexStatus: string | null): string | null => {
  if (indexStatus === null) {
    return null;
  }
  if (DATA_REBUILD_INDEX_STATUS_SET.has(indexStatus)) {
    return TrainingModeEnum.rebuildIndex;
  }
  if (DATA_REBUILD_SYNONYM_STATUS_SET.has(indexStatus)) {
    return TrainingModeEnum.rebuildSynonym;
  }
  return indexStatus;
};

const getTrainingModeRank = (mode: string | null): number => {
  if (mode !== null && Object.hasOwn(trainingModeRankMap, mode)) {
    return trainingModeRankMap[mode as TrainingModeEnum];
  }
  return 999;
};

const DATA_RANK5_WORK_STATUSES = DATA_DOCUMENT_WORK_STATUSES.filter(
  (status) => getTrainingModeRank(resolveDataMode(status)) === 5
);

/** 索引友好的 NO-PAD 字节精确 `IN` 谓词：前导 `utf8mb4_bin` 十六进制绑定命中索引，后接 `CAST(... AS BINARY)` 排除尾空格。 */
const sqlIndexedBinaryIn = (column: string, values: readonly string[]): RawBuilder<SqlBool> => {
  const colRef = sql.ref(column);
  const binValues = sql.join(values.map((value) => sqlOceanBaseUtf8Bin(value)));
  return sql<SqlBool>`(${colRef} IN (${binValues}) AND ${sqlBinaryIn(column, values)})`;
};

const compareSummaryItems = (
  left: TrainingErrorSummaryItem,
  right: TrainingErrorSummaryItem
): number => {
  if (left.modeRank !== right.modeRank) {
    return left.modeRank - right.modeRank;
  }
  if (left.chunkIndex !== right.chunkIndex) {
    return left.chunkIndex - right.chunkIndex;
  }
  return compareOceanBaseUtf8(left._id, right._id);
};

const chunkIdsForBudget = ({
  ids,
  fixedParams,
  estimateParams = () => 1
}: {
  ids: readonly string[] | undefined;
  fixedParams: number;
  estimateParams?: (id: string) => number;
}): Array<string[] | undefined> => {
  if (ids === undefined) {
    return [undefined];
  }
  if (ids.length === 0) {
    return [];
  }
  const available = Math.max(1, 1_500 - fixedParams);
  return chunkOceanBaseByParamBudget({
    items: ids,
    estimateParams,
    maxParams: available
  });
};

const chunkObjectsForBudget = <T>({
  items,
  fixedParams,
  estimateParams
}: {
  items: readonly T[];
  fixedParams: number;
  estimateParams: (item: T) => number;
}): T[][] => {
  if (items.length === 0) {
    return [];
  }
  const available = Math.max(1, 1_500 - fixedParams);
  return chunkOceanBaseByParamBudget({
    items,
    estimateParams,
    maxParams: available
  });
};

const extractParseErrorMsg = (trainingJson: unknown): unknown => {
  const parsed = parseOceanBaseJsonColumn(trainingJson);
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.parse)) {
    return undefined;
  }
  return parsed.parse.errorMsg;
};

const toSafeCount = (raw: unknown): number => {
  const normalized = parseOceanBaseIntegerColumn(raw ?? 0);
  if (typeof normalized !== 'number' || !Number.isSafeInteger(normalized) || normalized < 0) {
    throw new DbError({
      code: 'DB_OPERATION_FAILED',
      message: `OceanBase aggregate count returned invalid integer: ${String(raw)}`
    });
  }
  return normalized;
};

const buildDeletingFilterContext = (paused: PausedCollections): DeletingFilterContext => {
  if (paused.deletingIds.length === 0) {
    return { useNotExistsDeleting: false };
  }
  if (paused.deletingIds.length <= INLINE_DELETING_ID_THRESHOLD) {
    return {
      inlineDeletingIds: paused.deletingIds,
      useNotExistsDeleting: false
    };
  }
  return { useNotExistsDeleting: true };
};

const applyDeletingExclusion = <
  DB extends DatasetTrainingErrorDatabase,
  TB extends keyof DB & string,
  O
>(
  qb: SelectQueryBuilder<DB, TB, O>,
  params: {
    colRef: 'collection_id' | 'd.collection_id';
    scope: ResolvedScope;
    deleting: DeletingFilterContext;
  }
): SelectQueryBuilder<DB, TB, O> => {
  const { colRef, scope, deleting } = params;
  const colExpr = sql.ref(colRef);
  if (deleting.inlineDeletingIds !== undefined) {
    // 软删集合 <= 400 时内联 NOT IN，与参数预算分片联动且直出简洁计划。
    return qb.where(sql<SqlBool>`${colExpr} NOT IN (${sql.join(deleting.inlineDeletingIds)})`);
  }
  if (!deleting.useNotExistsDeleting) {
    return qb;
  }
  // 软删集合 > 400 时走主键 NOT EXISTS，零参数膨胀且避免 SQL 计数/LIMIT 混入已删集合。
  return qb.where(
    sql<SqlBool>`NOT EXISTS (SELECT 1 FROM ${sql.table(DATASET_COLLECTIONS_TABLE)} AS dc_del WHERE dc_del.\`_id\` = ${colExpr} AND dc_del.\`team_id\` = ${scope.teamId} AND dc_del.\`dataset_id\` = ${scope.datasetId} AND dc_del.\`delete_time\` IS NOT NULL)`
  );
};

const createKeysetCollectionStream = (
  fetchBatch: (cursor: string | undefined) => Promise<CollectionCountRow[]>
) => {
  let buffer: CollectionCountRow[] = [];
  let cursor: string | undefined;
  let index = 0;
  let exhausted = false;

  const ensureLoaded = async (): Promise<void> => {
    if (exhausted || index < buffer.length) {
      return;
    }
    const rows = await fetchBatch(cursor);
    buffer = rows;
    index = 0;
    if (rows.length > 0) {
      cursor = rows[rows.length - 1]!.collectionId;
    }
    if (rows.length < COLLECTION_GROUP_BATCH_SIZE) {
      exhausted = true;
    }
  };

  return {
    async peek(): Promise<CollectionCountRow | undefined> {
      await ensureLoaded();
      return buffer[index];
    },
    consume(): void {
      index += 1;
    }
  };
};

const createChunkedCollectionStream = ({
  chunks,
  fetchChunkBatch
}: {
  chunks: readonly string[][];
  fetchChunkBatch: (params: {
    chunk: string[];
    cursor: string | undefined;
  }) => Promise<CollectionCountRow[]>;
}) => {
  let chunkIndex = 0;
  let currentStream: ReturnType<typeof createKeysetCollectionStream> | undefined;

  return {
    async peek(): Promise<CollectionCountRow | undefined> {
      while (chunkIndex < chunks.length) {
        if (currentStream === undefined) {
          const chunk = chunks[chunkIndex]!;
          currentStream = createKeysetCollectionStream((cursor) =>
            fetchChunkBatch({ chunk, cursor })
          );
        }
        const item = await currentStream.peek();
        if (item !== undefined) {
          return item;
        }
        chunkIndex += 1;
        currentStream = undefined;
      }
      return undefined;
    },
    consume(): void {
      currentStream?.consume();
    }
  };
};

const buildChunkRankSumQuery = (
  qb: SelectQueryBuilder<DatasetTrainingErrorDatabase, typeof DATASET_DATAS_TABLE, object>
) =>
  qb.select([
    sql<unknown>`COALESCE(SUM(CASE WHEN ${sqlBinaryEq('index_status', DatasetDataIndexStageEnum.imageParse)} THEN 1 ELSE 0 END), 0)`.as(
      'r1'
    ),
    sql<unknown>`COALESCE(SUM(CASE WHEN ${sqlBinaryEq('index_status', DatasetDataIndexStageEnum.image)} THEN 1 ELSE 0 END), 0)`.as(
      'r3'
    ),
    sql<unknown>`COALESCE(SUM(CASE WHEN ${sqlBinaryEq('index_status', DatasetDataIndexStageEnum.auto)} THEN 1 ELSE 0 END), 0)`.as(
      'r4'
    ),
    sql<unknown>`COALESCE(SUM(CASE WHEN ${sqlBinaryIn('index_status', DATA_RANK5_WORK_STATUSES)} THEN 1 ELSE 0 END), 0)`.as(
      'r5'
    )
  ]);

const applyChunkItemCursor = <O>(
  qb: SelectQueryBuilder<DatasetTrainingErrorDatabase, typeof DATASET_DATAS_TABLE, O>,
  lastItem: TrainingErrorSummaryItem | undefined
) => {
  if (lastItem === undefined) {
    return qb;
  }
  return qb.where((eb) =>
    eb.or([
      sql<SqlBool>`COALESCE(${sql.ref('chunk_index')}, 0) > ${lastItem.chunkIndex}`,
      eb.and([
        sql<SqlBool>`COALESCE(${sql.ref('chunk_index')}, 0) = ${lastItem.chunkIndex}`,
        eb('_id', '>', lastItem._id)
      ])
    ])
  );
};

const applyQaItemCursor = <O>(
  qb: SelectQueryBuilder<DatasetTrainingErrorDatabase, typeof DATASET_QA_TRAININGS_TABLE, O>,
  lastItem: TrainingErrorSummaryItem | undefined
) => {
  if (lastItem === undefined) {
    return qb;
  }
  return qb.where((eb) =>
    eb.or([
      sql<SqlBool>`COALESCE(${sql.ref('chunk_index')}, 0) > ${lastItem.chunkIndex}`,
      eb.and([
        sql<SqlBool>`COALESCE(${sql.ref('chunk_index')}, 0) = ${lastItem.chunkIndex}`,
        eb('_id', '>', lastItem._id)
      ])
    ])
  );
};

const getChunkStatusesForRank = (rank: RankBucket): string[] => {
  if (rank === 1) return [DatasetDataIndexStageEnum.imageParse];
  if (rank === 3) return [DatasetDataIndexStageEnum.image];
  if (rank === 4) return [DatasetDataIndexStageEnum.auto];
  if (rank === 5) return DATA_RANK5_WORK_STATUSES;
  return [];
};

const getRankBucketCount = (row: ChunkRankBuckets, rank: RankBucket): number => {
  if (rank === 1) return row.r1;
  if (rank === 3) return row.r3;
  if (rank === 4) return row.r4;
  if (rank === 5) return row.r5;
  return 0;
};

/**
 * 跨集合训练异常只读 CQRS 视图的 OceanBase（Kysely + mysql2）仓储实现。
 *
 * - 全路径通过 SQL 下推计数、`GROUP BY` 分组、分桶排序与有界游标归并，避免小页查询加载全量异常；
 * - 摘要选页与回表复用同一套作用域/资格条件；分块回表经单条 `LEFT JOIN dataset_data_indexes` 在同一快照还原正文与索引；
 * - 状态谓词统一使用 `sqlIndexedBinaryEq` / `sqlIndexedBinaryIn`，消除明文与二进制绑定混用。
 */
export class OceanBaseDatasetTrainingErrorRepository
  extends OceanBaseRepositoryBase<
    DatasetTrainingErrorDatabase,
    typeof DATASET_COLLECTIONS_TABLE,
    typeof DatasetTrainingErrorItemReadSchema
  >
  implements DatasetTrainingErrorRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: DATASET_COLLECTIONS_TABLE,
      readSchema: DatasetTrainingErrorItemReadSchema,
      runtime
    });
  }

  private resolveScopeIds(scope: DatasetTrainingErrorScope): ResolvedScope | null {
    const teamId = this.tryNormalizeId(scope.teamId);
    const datasetId = this.tryNormalizeId(scope.datasetId);
    if (teamId === null || datasetId === null) {
      return null;
    }

    const collectionIds = resolveEntityIdScope({
      singleId: scope.collectionId,
      multiIds: scope.collectionIds
    });
    if (collectionIds === null) {
      return null;
    }

    return {
      teamId,
      datasetId,
      // 预先按 UTF-8 字节序排序，保证后续分片两两互斥且全局有序，支撑有界流式归并。
      ...(collectionIds !== undefined
        ? { collectionIds: [...collectionIds].sort(compareOceanBaseUtf8) }
        : {})
    };
  }

  private applyParseErrorScope<O>(
    qb: SelectQueryBuilder<DatasetTrainingErrorDatabase, typeof DATASET_COLLECTIONS_TABLE, O>,
    params: { scope: ResolvedScope; colChunk?: string[] }
  ) {
    return qb
      .where('team_id', '=', params.scope.teamId)
      .where('dataset_id', '=', params.scope.datasetId)
      .where('delete_time', 'is', null)
      .where(sqlIndexedBinaryEq('training_parse_status', 'error'))
      .$if(params.colChunk !== undefined, (q) => q.where('_id', 'in', params.colChunk!));
  }

  private applyParsePausedScope<O>(
    qb: SelectQueryBuilder<DatasetTrainingErrorDatabase, typeof DATASET_COLLECTIONS_TABLE, O>,
    params: { scope: ResolvedScope; colChunk?: string[] }
  ) {
    return qb
      .where('team_id', '=', params.scope.teamId)
      .where('dataset_id', '=', params.scope.datasetId)
      .where('delete_time', 'is', null)
      .where(sqlIndexedBinaryIn('training_status', PAUSED_TRAINING_STATUSES))
      .where(sqlIndexedBinaryEq('training_parse_status', 'active'))
      .$if(params.colChunk !== undefined, (q) => q.where('_id', 'in', params.colChunk!));
  }

  private applyQaErrorScope<O>(
    qb: SelectQueryBuilder<DatasetTrainingErrorDatabase, typeof DATASET_QA_TRAININGS_TABLE, O>,
    params: {
      scope: ResolvedScope;
      colChunk?: string[];
      deleting: DeletingFilterContext;
    }
  ) {
    const base = qb
      .where('team_id', '=', params.scope.teamId)
      .where('dataset_id', '=', params.scope.datasetId)
      .where(sqlIndexedBinaryEq('status', 'error'))
      .$if(params.colChunk !== undefined, (q) => q.where('collection_id', 'in', params.colChunk!));
    return applyDeletingExclusion(base, {
      colRef: 'collection_id',
      scope: params.scope,
      deleting: params.deleting
    });
  }

  private applyQaPausedScope<O>(
    qb: SelectQueryBuilder<DatasetTrainingErrorDatabase, typeof DATASET_QA_TRAININGS_TABLE, O>,
    params: { scope: ResolvedScope; pausedChunk: string[] }
  ) {
    return qb
      .where('team_id', '=', params.scope.teamId)
      .where('dataset_id', '=', params.scope.datasetId)
      .where('collection_id', 'in', params.pausedChunk)
      .where(sqlIndexedBinaryEq('status', 'active'));
  }

  private applyChunkErrorScope<O>(
    qb: SelectQueryBuilder<DatasetTrainingErrorDatabase, typeof DATASET_DATAS_TABLE, O>,
    params: {
      scope: ResolvedScope;
      colChunk?: string[];
      statuses: readonly string[];
      deleting: DeletingFilterContext;
    }
  ) {
    const base = qb
      .where('team_id', '=', params.scope.teamId)
      .where('dataset_id', '=', params.scope.datasetId)
      .where(sqlIndexedBinaryIn('index_status', params.statuses))
      .where('index_error', '=', 1)
      .$if(params.colChunk !== undefined, (q) => q.where('collection_id', 'in', params.colChunk!));
    return applyDeletingExclusion(base, {
      colRef: 'collection_id',
      scope: params.scope,
      deleting: params.deleting
    });
  }

  private applyChunkRebuildFailedScope<O>(
    qb: SelectQueryBuilder<DatasetTrainingErrorDatabase, typeof DATASET_DATAS_TABLE, O>,
    params: {
      scope: ResolvedScope;
      colChunk?: string[];
      deleting: DeletingFilterContext;
    }
  ) {
    const base = qb
      .where('team_id', '=', params.scope.teamId)
      .where('dataset_id', '=', params.scope.datasetId)
      .where(sqlIndexedBinaryIn('index_status', DATA_REBUILD_FAILED_STATUSES))
      .$if(params.colChunk !== undefined, (q) => q.where('collection_id', 'in', params.colChunk!));
    return applyDeletingExclusion(base, {
      colRef: 'collection_id',
      scope: params.scope,
      deleting: params.deleting
    });
  }

  private applyChunkPausedScope<O>(
    qb: SelectQueryBuilder<DatasetTrainingErrorDatabase, typeof DATASET_DATAS_TABLE, O>,
    params: {
      scope: ResolvedScope;
      pausedChunk: string[];
      statuses: readonly string[];
    }
  ) {
    // 排除 index_error = 1，使重建失败、显式错误与暂停阻塞三个分片严格互斥，避免重复计数。
    return qb
      .where('team_id', '=', params.scope.teamId)
      .where('dataset_id', '=', params.scope.datasetId)
      .where('collection_id', 'in', params.pausedChunk)
      .where(sqlIndexedBinaryIn('index_status', params.statuses))
      .where((eb) => eb.or([eb('index_error', 'is', null), eb('index_error', '!=', 1)]));
  }

  /** 按 `_id` 键集有界分页扫描软删与暂停集合，避免未传 `collectionIds` 时单条 SELECT 无上限。 */
  private async findPausedCollections({
    executor,
    scope
  }: {
    executor: QueryExecutor;
    scope: ResolvedScope;
  }): Promise<PausedCollections> {
    const deletingIds: string[] = [];
    const deletingIdSet = new Set<string>();
    const statusById = new Map<string, string>();

    const chunks = chunkIdsForBudget({
      ids: scope.collectionIds,
      fixedParams: 16
    });
    for (const colChunk of chunks) {
      // 锁定 fg_dc_pending_delete (team_id, dataset_id, delete_time, _id) 并按 (delete_time, _id) 键集推进，
      // 即使批量软删同毫秒时间戳也能避免 CBO 误选 fg_dc_del_ds 或 PRIMARY 跨租户扫描。
      let deletingCursor: { deleteTime: Date; id: string } | undefined;
      while (true) {
        const colChunkCond =
          colChunk !== undefined ? sql` AND \`_id\` IN (${sql.join(colChunk)})` : sql``;
        const cursorCond =
          deletingCursor !== undefined
            ? sql` AND \`delete_time\` >= ${deletingCursor.deleteTime} AND (\`delete_time\` > ${deletingCursor.deleteTime} OR (\`delete_time\` = ${deletingCursor.deleteTime} AND \`_id\` > ${deletingCursor.id}))`
            : sql``;
        const deletingResult = await sql<{ _id: string; delete_time: Date | null }>`
          SELECT \`_id\`, \`delete_time\`
          FROM ${sql.table(DATASET_COLLECTIONS_TABLE)} USE INDEX (\`fg_dc_pending_delete\`)
          WHERE \`team_id\` = ${scope.teamId}
            AND \`dataset_id\` = ${scope.datasetId}
            AND \`delete_time\` IS NOT NULL${colChunkCond}${cursorCond}
          ORDER BY \`delete_time\` ASC, \`_id\` ASC
          LIMIT ${PAUSED_COLLECTION_SCAN_BATCH_SIZE}
        `.execute(executor);
        const deletingRows = deletingResult.rows;
        for (const row of deletingRows) {
          if (!deletingIdSet.has(row._id)) {
            deletingIdSet.add(row._id);
            deletingIds.push(row._id);
          }
        }
        if (deletingRows.length < PAUSED_COLLECTION_SCAN_BATCH_SIZE) {
          break;
        }
        const lastRow = deletingRows[deletingRows.length - 1]!;
        if (lastRow.delete_time === null) {
          break;
        }
        deletingCursor = { deleteTime: lastRow.delete_time, id: lastRow._id };
      }

      // 逐个暂停状态走等值扫描，精确命中 fg_dc_team_ds_train (team_id, dataset_id, training_status, delete_time, _id)。
      for (const pausedStatus of PAUSED_TRAINING_STATUSES) {
        let pausedCursor: string | undefined;
        while (true) {
          const pausedRows = await executor
            .selectFrom(DATASET_COLLECTIONS_TABLE)
            .select(['_id', 'training_status'])
            .where('team_id', '=', scope.teamId)
            .where('dataset_id', '=', scope.datasetId)
            .where('delete_time', 'is', null)
            .where(sqlIndexedBinaryEq('training_status', pausedStatus))
            .$if(colChunk !== undefined, (qb) => qb.where('_id', 'in', colChunk!))
            .$if(pausedCursor !== undefined, (qb) => qb.where('_id', '>', pausedCursor!))
            .orderBy('_id', 'asc')
            .limit(PAUSED_COLLECTION_SCAN_BATCH_SIZE)
            .execute();
          for (const row of pausedRows) {
            if (row.training_status !== null && !deletingIdSet.has(row._id)) {
              statusById.set(row._id, row.training_status);
            }
          }
          if (pausedRows.length < PAUSED_COLLECTION_SCAN_BATCH_SIZE) {
            break;
          }
          pausedCursor = pausedRows[pausedRows.length - 1]!._id;
        }
      }
    }

    deletingIds.sort(compareOceanBaseUtf8);
    const pausedIds = Array.from(statusById.keys())
      .filter((id) => !deletingIdSet.has(id))
      .sort(compareOceanBaseUtf8);
    return {
      deletingIds,
      deletingIdSet,
      pausedIds,
      pausedIdSet: new Set(pausedIds),
      statusById
    };
  }

  private async hasMatchExcludingDeleting({
    fetchBatch,
    deletingIdSet
  }: {
    fetchBatch: (afterCollectionId?: string) => Promise<Array<{ collection_id: string }>>;
    deletingIdSet: ReadonlySet<string>;
  }): Promise<boolean> {
    if (deletingIdSet.size <= INLINE_DELETING_ID_THRESHOLD) {
      const rows = await fetchBatch(undefined);
      return rows.some((row) => !deletingIdSet.has(row.collection_id));
    }

    let cursor: string | undefined;
    while (true) {
      const rows = await fetchBatch(cursor);
      if (rows.length === 0) {
        return false;
      }
      if (rows.some((row) => !deletingIdSet.has(row.collection_id))) {
        return true;
      }
      if (rows.length < HAS_ERRORS_SCAN_BATCH_SIZE) {
        return false;
      }
      cursor = rows[rows.length - 1]!.collection_id;
    }
  }

  async hasErrors(
    scope: DatasetTrainingErrorScope,
    options?: { useReadReplica?: boolean }
  ): Promise<boolean> {
    const executor = this.readDb({ useReadReplica: options?.useReadReplica ?? true });
    const resolved = this.resolveScopeIds(scope);
    if (resolved === null) {
      return false;
    }

    const paused = await this.findPausedCollections({ executor, scope: resolved });
    const inlineDeletingIds =
      paused.deletingIds.length > 0 && paused.deletingIds.length <= INLINE_DELETING_ID_THRESHOLD
        ? paused.deletingIds
        : undefined;
    const baseFixedParams = QUERY_FIXED_PARAM_BUFFER + (inlineDeletingIds?.length ?? 0);
    const scopeChunks = chunkIdsForBudget({
      ids: resolved.collectionIds,
      fixedParams: baseFixedParams
    });
    const inlineDeleting: DeletingFilterContext = {
      inlineDeletingIds,
      useNotExistsDeleting: false
    };

    // 1. 解析错误与暂停阻塞的活跃解析任务。
    for (const colChunk of scopeChunks) {
      const parseErr = await this.applyParseErrorScope(
        executor.selectFrom(DATASET_COLLECTIONS_TABLE).select(['_id']),
        { scope: resolved, colChunk }
      )
        .limit(1)
        .executeTakeFirst();
      if (parseErr !== undefined) {
        return true;
      }

      if (paused.pausedIds.length > 0) {
        const parsePaused = await this.applyParsePausedScope(
          executor.selectFrom(DATASET_COLLECTIONS_TABLE).select(['_id']),
          { scope: resolved, colChunk }
        )
          .limit(1)
          .executeTakeFirst();
        if (parsePaused !== undefined) {
          return true;
        }
      }
    }

    // 2. QA 训练失败项与额度暂停阻塞项。
    for (const colChunk of scopeChunks) {
      const qaErrorFound = await this.hasMatchExcludingDeleting({
        deletingIdSet: paused.deletingIdSet,
        fetchBatch: (afterCollectionId) => {
          const needsScan = paused.deletingIdSet.size > INLINE_DELETING_ID_THRESHOLD;
          // 按 (team_id, dataset_id, collection_id) 键集去重扫描，命中 fg_dqt_scope_status_chunk_id 避免跨租户扫 PRIMARY。
          return this.applyQaErrorScope(
            executor
              .selectFrom(DATASET_QA_TRAININGS_TABLE)
              .select(['collection_id'])
              .$if(needsScan, (qb) => qb.distinct()),
            { scope: resolved, colChunk, deleting: inlineDeleting }
          )
            .$if(afterCollectionId !== undefined, (qb) =>
              qb.where('collection_id', '>', afterCollectionId!)
            )
            .$if(needsScan, (qb) => qb.orderBy('collection_id', 'asc'))
            .limit(needsScan ? HAS_ERRORS_SCAN_BATCH_SIZE : 1)
            .execute();
        }
      });
      if (qaErrorFound) {
        return true;
      }
    }

    const pausedChunks = chunkIdsForBudget({
      ids: paused.pausedIds,
      fixedParams: PAUSED_QUERY_FIXED_PARAM_BUFFER
    });
    for (const pausedChunk of pausedChunks) {
      if (pausedChunk === undefined || pausedChunk.length === 0) continue;
      const qaPaused = await this.applyQaPausedScope(
        executor.selectFrom(DATASET_QA_TRAININGS_TABLE).select(['_id']),
        { scope: resolved, pausedChunk }
      )
        .limit(1)
        .executeTakeFirst();
      if (qaPaused !== undefined) {
        return true;
      }
    }

    // 3. 分块显式失败、重建失败与额度暂停阻塞项。
    for (const colChunk of scopeChunks) {
      const chunkErrorFound = await this.hasMatchExcludingDeleting({
        deletingIdSet: paused.deletingIdSet,
        fetchBatch: (afterCollectionId) => {
          const needsScan = paused.deletingIdSet.size > INLINE_DELETING_ID_THRESHOLD;
          // 按 collection_id 键集去重扫描，命中 fg_dd_team_ds_status_col 避免跨租户扫 PRIMARY。
          return this.applyChunkErrorScope(
            executor
              .selectFrom(DATASET_DATAS_TABLE)
              .select(['collection_id'])
              .$if(needsScan, (qb) => qb.distinct()),
            {
              scope: resolved,
              colChunk,
              statuses: DATA_DOCUMENT_WORK_STATUSES,
              deleting: inlineDeleting
            }
          )
            .$if(afterCollectionId !== undefined, (qb) =>
              qb.where('collection_id', '>', afterCollectionId!)
            )
            .$if(needsScan, (qb) => qb.orderBy('collection_id', 'asc'))
            .limit(needsScan ? HAS_ERRORS_SCAN_BATCH_SIZE : 1)
            .execute();
        }
      });
      if (chunkErrorFound) {
        return true;
      }

      const rebuildFailedFound = await this.hasMatchExcludingDeleting({
        deletingIdSet: paused.deletingIdSet,
        fetchBatch: (afterCollectionId) => {
          const needsScan = paused.deletingIdSet.size > INLINE_DELETING_ID_THRESHOLD;
          return this.applyChunkRebuildFailedScope(
            executor
              .selectFrom(DATASET_DATAS_TABLE)
              .select(['collection_id'])
              .$if(needsScan, (qb) => qb.distinct()),
            { scope: resolved, colChunk, deleting: inlineDeleting }
          )
            .$if(afterCollectionId !== undefined, (qb) =>
              qb.where('collection_id', '>', afterCollectionId!)
            )
            .$if(needsScan, (qb) => qb.orderBy('collection_id', 'asc'))
            .limit(needsScan ? HAS_ERRORS_SCAN_BATCH_SIZE : 1)
            .execute();
        }
      });
      if (rebuildFailedFound) {
        return true;
      }
    }

    for (const pausedChunk of pausedChunks) {
      if (pausedChunk === undefined || pausedChunk.length === 0) continue;
      const chunkPaused = await this.applyChunkPausedScope(
        executor.selectFrom(DATASET_DATAS_TABLE).select(['_id']),
        { scope: resolved, pausedChunk, statuses: DATA_DOCUMENT_WORK_STATUSES }
      )
        .limit(1)
        .executeTakeFirst();
      if (chunkPaused !== undefined) {
        return true;
      }
    }

    return false;
  }

  /** 按 `modeRank` 桶在 SQL 侧精确计数，返回总数与每个非空互斥分片（供选页跳过空桶及越界桶）。 */
  private async countBucketPartitions({
    executor,
    scope,
    paused
  }: {
    executor: QueryExecutor;
    scope: ResolvedScope;
    paused: PausedCollections;
  }): Promise<{
    total: number;
    bucketCounts: BucketCountMap;
    partitionsByRank: Record<RankBucket, BucketPartitionState[]>;
  }> {
    const deleting = buildDeletingFilterContext(paused);
    const scopeChunks = chunkIdsForBudget({
      ids: scope.collectionIds,
      fixedParams: QUERY_FIXED_PARAM_BUFFER + (deleting.inlineDeletingIds?.length ?? 0)
    });
    const pausedChunks = chunkIdsForBudget({
      ids: paused.pausedIds,
      fixedParams: PAUSED_QUERY_FIXED_PARAM_BUFFER
    });

    const bucketCounts: BucketCountMap = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    const partitionsByRank: Record<RankBucket, BucketPartitionState[]> = {
      0: [],
      1: [],
      2: [],
      3: [],
      4: [],
      5: []
    };
    const pushPartition = ({
      rank,
      count,
      partition
    }: {
      rank: RankBucket;
      count: number;
      partition: RankPartitionDescriptor;
    }) => {
      if (count <= 0) return;
      bucketCounts[rank] += count;
      partitionsByRank[rank].push({ count, partition });
    };

    for (const colChunk of scopeChunks) {
      const parseErrRow = await this.applyParseErrorScope(
        executor.selectFrom(DATASET_COLLECTIONS_TABLE).select(sql<unknown>`COUNT(*)`.as('cnt')),
        { scope, colChunk }
      ).executeTakeFirst();
      pushPartition({
        rank: 0,
        count: toSafeCount(parseErrRow?.cnt),
        partition: { kind: 'parse_error', colChunk }
      });

      if (paused.pausedIds.length > 0) {
        const parsePausedRow = await this.applyParsePausedScope(
          executor.selectFrom(DATASET_COLLECTIONS_TABLE).select(sql<unknown>`COUNT(*)`.as('cnt')),
          { scope, colChunk }
        ).executeTakeFirst();
        pushPartition({
          rank: 0,
          count: toSafeCount(parsePausedRow?.cnt),
          partition: { kind: 'parse_paused', colChunk }
        });
      }

      const qaErrRow = await this.applyQaErrorScope(
        executor.selectFrom(DATASET_QA_TRAININGS_TABLE).select(sql<unknown>`COUNT(*)`.as('cnt')),
        { scope, colChunk, deleting }
      ).executeTakeFirst();
      pushPartition({
        rank: 2,
        count: toSafeCount(qaErrRow?.cnt),
        partition: { kind: 'qa_error', colChunk }
      });

      const chunkErrRaw = await this.applyChunkErrorScope(
        buildChunkRankSumQuery(executor.selectFrom(DATASET_DATAS_TABLE)),
        { scope, colChunk, statuses: DATA_DOCUMENT_WORK_STATUSES, deleting }
      ).executeTakeFirst();
      const chunkErrCounts: ChunkRankBuckets = {
        r1: toSafeCount(chunkErrRaw?.r1),
        r3: toSafeCount(chunkErrRaw?.r3),
        r4: toSafeCount(chunkErrRaw?.r4),
        r5: toSafeCount(chunkErrRaw?.r5)
      };
      for (const rank of [1, 3, 4, 5] as const) {
        pushPartition({
          rank,
          count: getRankBucketCount(chunkErrCounts, rank),
          partition: {
            kind: 'chunk_error',
            colChunk,
            statuses: getChunkStatusesForRank(rank)
          }
        });
      }

      const rebuildFailedRow = await this.applyChunkRebuildFailedScope(
        executor.selectFrom(DATASET_DATAS_TABLE).select(sql<unknown>`COUNT(*)`.as('cnt')),
        { scope, colChunk, deleting }
      ).executeTakeFirst();
      pushPartition({
        rank: 5,
        count: toSafeCount(rebuildFailedRow?.cnt),
        partition: {
          kind: 'chunk_rebuild_failed',
          colChunk
        }
      });
    }

    for (const pausedChunk of pausedChunks) {
      if (pausedChunk === undefined || pausedChunk.length === 0) continue;

      const qaPausedRow = await this.applyQaPausedScope(
        executor.selectFrom(DATASET_QA_TRAININGS_TABLE).select(sql<unknown>`COUNT(*)`.as('cnt')),
        { scope, pausedChunk }
      ).executeTakeFirst();
      pushPartition({
        rank: 2,
        count: toSafeCount(qaPausedRow?.cnt),
        partition: { kind: 'qa_paused', pausedChunk }
      });

      const chunkPausedRaw = await this.applyChunkPausedScope(
        buildChunkRankSumQuery(executor.selectFrom(DATASET_DATAS_TABLE)),
        { scope, pausedChunk, statuses: DATA_DOCUMENT_WORK_STATUSES }
      ).executeTakeFirst();
      const chunkPausedCounts: ChunkRankBuckets = {
        r1: toSafeCount(chunkPausedRaw?.r1),
        r3: toSafeCount(chunkPausedRaw?.r3),
        r4: toSafeCount(chunkPausedRaw?.r4),
        r5: toSafeCount(chunkPausedRaw?.r5)
      };
      for (const rank of [1, 3, 4, 5] as const) {
        pushPartition({
          rank,
          count: getRankBucketCount(chunkPausedCounts, rank),
          partition: {
            kind: 'chunk_paused',
            pausedChunk,
            statuses: getChunkStatusesForRank(rank)
          }
        });
      }
    }

    const total =
      bucketCounts[0] +
      bucketCounts[1] +
      bucketCounts[2] +
      bucketCounts[3] +
      bucketCounts[4] +
      bucketCounts[5];
    return { total, bucketCounts, partitionsByRank };
  }

  private async fetchPartitionSummarySlice({
    executor,
    scope,
    deleting,
    partition,
    rank,
    lastItem,
    offset,
    limit
  }: {
    executor: QueryExecutor;
    scope: ResolvedScope;
    deleting: DeletingFilterContext;
    partition: RankPartitionDescriptor;
    rank: RankBucket;
    lastItem?: TrainingErrorSummaryItem;
    offset?: number;
    limit: number;
  }): Promise<TrainingErrorSummaryItem[]> {
    if (limit <= 0) {
      return [];
    }
    const useOffset = offset !== undefined && offset > 0;

    if (partition.kind === 'parse_error' || partition.kind === 'parse_paused') {
      const baseQuery =
        partition.kind === 'parse_error'
          ? this.applyParseErrorScope(
              executor.selectFrom(DATASET_COLLECTIONS_TABLE).select(['_id']),
              { scope, colChunk: partition.colChunk }
            )
          : this.applyParsePausedScope(
              executor.selectFrom(DATASET_COLLECTIONS_TABLE).select(['_id']),
              { scope, colChunk: partition.colChunk }
            );
      const rows = await baseQuery
        .$if(lastItem !== undefined, (qb) => qb.where('_id', '>', lastItem!._id))
        .orderBy('_id', 'asc')
        .limit(limit)
        .$if(useOffset, (qb) => qb.offset(offset!))
        .execute();
      return rows.map((row) => ({
        source: 'parse',
        _id: row._id,
        collectionId: row._id,
        mode: TrainingModeEnum.parse,
        modeRank: trainingModeRankMap[TrainingModeEnum.parse],
        chunkIndex: 0
      }));
    }

    if (partition.kind === 'qa_error' || partition.kind === 'qa_paused') {
      const baseQuery =
        partition.kind === 'qa_error'
          ? this.applyQaErrorScope(
              executor
                .selectFrom(DATASET_QA_TRAININGS_TABLE)
                .select(['_id', 'collection_id', 'chunk_index']),
              { scope, colChunk: partition.colChunk, deleting }
            )
          : this.applyQaPausedScope(
              executor
                .selectFrom(DATASET_QA_TRAININGS_TABLE)
                .select(['_id', 'collection_id', 'chunk_index']),
              { scope, pausedChunk: partition.pausedChunk }
            );
      const rows = await applyQaItemCursor(baseQuery, lastItem)
        .orderBy(sql`COALESCE(${sql.ref('chunk_index')}, 0)`, 'asc')
        .orderBy('_id', 'asc')
        .limit(limit)
        .$if(useOffset, (qb) => qb.offset(offset!))
        .execute();
      return rows.map((row) => ({
        source: 'qa',
        _id: row._id,
        collectionId: row.collection_id,
        mode: TrainingModeEnum.qa,
        modeRank: rank,
        chunkIndex: row.chunk_index ?? 0
      }));
    }

    const baseQuery = (() => {
      if (partition.kind === 'chunk_error') {
        return this.applyChunkErrorScope(
          executor
            .selectFrom(DATASET_DATAS_TABLE)
            .select(['_id', 'collection_id', 'index_status', 'chunk_index']),
          { scope, colChunk: partition.colChunk, statuses: partition.statuses, deleting }
        );
      }
      if (partition.kind === 'chunk_rebuild_failed') {
        return this.applyChunkRebuildFailedScope(
          executor
            .selectFrom(DATASET_DATAS_TABLE)
            .select(['_id', 'collection_id', 'index_status', 'chunk_index']),
          { scope, colChunk: partition.colChunk, deleting }
        );
      }
      if (partition.kind === 'chunk_paused') {
        return this.applyChunkPausedScope(
          executor
            .selectFrom(DATASET_DATAS_TABLE)
            .select(['_id', 'collection_id', 'index_status', 'chunk_index']),
          { scope, pausedChunk: partition.pausedChunk, statuses: partition.statuses }
        );
      }
      return undefined;
    })();
    if (baseQuery === undefined) {
      return [];
    }

    const rows = await applyChunkItemCursor(baseQuery, lastItem)
      .orderBy(sql`COALESCE(${sql.ref('chunk_index')}, 0)`, 'asc')
      .orderBy('_id', 'asc')
      .limit(limit)
      .$if(useOffset, (qb) => qb.offset(offset!))
      .execute();
    return rows.map((row) => {
      const mode = resolveDataMode(row.index_status);
      return {
        source: 'chunk',
        _id: row._id,
        collectionId: row.collection_id,
        mode,
        modeRank: getTrainingModeRank(mode),
        chunkIndex: row.chunk_index ?? 0
      };
    });
  }

  private async fetchRankedPageSummaries({
    executor,
    scope,
    paused,
    offset,
    limit
  }: {
    executor: QueryExecutor;
    scope: ResolvedScope;
    paused: PausedCollections;
    offset: number;
    limit: number;
  }): Promise<{ summaries: TrainingErrorSummaryItem[]; total: number }> {
    const { total, bucketCounts, partitionsByRank } = await this.countBucketPartitions({
      executor,
      scope,
      paused
    });
    if (total === 0 || offset >= total || isQueryOffsetOutOfRange(offset, limit)) {
      return { summaries: [], total };
    }

    const deleting = buildDeletingFilterContext(paused);
    const summaries: TrainingErrorSummaryItem[] = [];
    let remainingOffset = offset;
    let remainingLimit = limit;

    for (const rank of [0, 1, 2, 3, 4, 5] as const) {
      if (remainingLimit <= 0) break;
      const bucketCount = bucketCounts[rank];
      if (bucketCount === 0) continue;
      if (remainingOffset >= bucketCount) {
        remainingOffset -= bucketCount;
        continue;
      }

      const sliceOffset = remainingOffset;
      const sliceLimit = Math.min(remainingLimit, bucketCount - sliceOffset);
      remainingOffset = 0;

      const activePartitions = partitionsByRank[rank];
      if (activePartitions.length === 1) {
        const rows = await this.fetchPartitionSummarySlice({
          executor,
          scope,
          deleting,
          partition: activePartitions[0]!.partition,
          rank,
          offset: sliceOffset,
          limit: sliceLimit
        });
        summaries.push(...rows);
      } else if (activePartitions.length > 1) {
        // 仅在同 rank 桶存在多个互斥分片时执行有界 K 路键集归并，首页批大小严格收敛为 sliceLimit。
        const batchSize =
          sliceOffset === 0
            ? sliceLimit
            : Math.min(
                Math.max(sliceLimit, ITEM_MERGE_DEFAULT_BATCH_SIZE),
                ITEM_MERGE_MAX_BATCH_SIZE
              );
        const merged = await mergeSortedPartitionWindow({
          partitions: activePartitions,
          offset: sliceOffset,
          limit: sliceLimit,
          batchSize,
          compare: compareSummaryItems,
          fetchBatch: ({ partition, lastItem, limit: batchLimit }) =>
            this.fetchPartitionSummarySlice({
              executor,
              scope,
              deleting,
              partition: partition.partition,
              rank,
              lastItem,
              limit: batchLimit
            })
        });
        summaries.push(...merged);
      }

      remainingLimit -= sliceLimit;
    }

    return { summaries, total };
  }

  /**
   * 按摘要 ID 回表并复用与选页一致的作用域和异常/暂停资格条件：
   * - 已在摘要与回表之间恢复正常的记录会被自然过滤，避免产出无错误无暂停原因或 `mode=unknown` 的幽灵项；
   * - 分块与回退子索引经单条 `LEFT JOIN dataset_data_indexes` 在同一快照读取并按 `seq` 还原。
   */
  private async hydrateSummaryItems({
    executor,
    scope,
    items,
    paused
  }: {
    executor: QueryExecutor;
    scope: ResolvedScope;
    items: readonly TrainingErrorSummaryItem[];
    paused: PausedCollections;
  }): Promise<Map<string, DatasetTrainingErrorItemDTO>> {
    const parseIds: string[] = [];
    const qaItems: TrainingErrorSummaryItem[] = [];
    const chunkItems: TrainingErrorSummaryItem[] = [];
    for (const item of items) {
      if (item.source === 'parse') parseIds.push(item._id);
      else if (item.source === 'qa') qaItems.push(item);
      else chunkItems.push(item);
    }

    const deleting = buildDeletingFilterContext(paused);
    const fixedWithDeleting = QUERY_FIXED_PARAM_BUFFER + (deleting.inlineDeletingIds?.length ?? 0);
    const rawByKey = new Map<string, Record<string, unknown>>();

    // 1. 解析异常/暂停回表复核。
    for (const idChunk of chunkIdsForBudget({
      ids: parseIds,
      fixedParams: QUERY_FIXED_PARAM_BUFFER
    })) {
      if (idChunk === undefined || idChunk.length === 0) continue;
      const rows = await executor
        .selectFrom(DATASET_COLLECTIONS_TABLE)
        .select([
          '_id',
          'team_id',
          'tmb_id',
          'dataset_id',
          'training_status',
          'training_parse_status',
          'training_json'
        ])
        .where('team_id', '=', scope.teamId)
        .where('dataset_id', '=', scope.datasetId)
        .where('delete_time', 'is', null)
        .where('_id', 'in', idChunk)
        .where((eb) =>
          eb.or([
            sqlIndexedBinaryEq('training_parse_status', 'error'),
            eb.and([
              sqlIndexedBinaryIn('training_status', PAUSED_TRAINING_STATUSES),
              sqlIndexedBinaryEq('training_parse_status', 'active')
            ])
          ])
        )
        .execute();
      for (const row of rows) {
        const isParseError = row.training_parse_status === 'error';
        const isPaused =
          row.training_status !== null &&
          PAUSED_TRAINING_STATUS_SET.has(row.training_status) &&
          row.training_parse_status === 'active';
        if (!isParseError && !isPaused) {
          continue;
        }
        const isCollectionPaused =
          row.training_status !== null && PAUSED_TRAINING_STATUS_SET.has(row.training_status);
        rawByKey.set(`parse:${row._id}`, {
          _id: row._id,
          teamId: row.team_id,
          tmbId: row.tmb_id,
          datasetId: row.dataset_id,
          collectionId: row._id,
          q: '',
          a: '',
          chunkIndex: 0,
          expireAt: EPOCH,
          lockTime: isCollectionPaused ? BLOCKED_LOCK_TIME : EPOCH,
          retryCount: 0,
          weight: 0,
          mode: TrainingModeEnum.parse,
          indexes: [],
          ...(isParseError
            ? { errorMsg: extractParseErrorMsg(row.training_json) }
            : { pausedStatus: row.training_status ?? undefined })
        });
      }
    }

    // 2. QA 异常/暂停回表复核（每批最多 2 参数/条，预留同批 pausedIds 空间确保总参数 <= 1500）。
    for (const batch of chunkObjectsForBudget({
      items: qaItems,
      fixedParams: fixedWithDeleting,
      estimateParams: () => 2
    })) {
      const idChunk = batch.map((item) => item._id);
      const batchPausedIds = Array.from(
        new Set(
          batch.map((item) => item.collectionId).filter((colId) => paused.pausedIdSet.has(colId))
        )
      );
      const qaQuery = applyDeletingExclusion(
        executor
          .selectFrom(DATASET_QA_TRAININGS_TABLE)
          .select([
            '_id',
            'team_id',
            'tmb_id',
            'dataset_id',
            'collection_id',
            'q',
            'chunk_index',
            'data_metadata',
            sql<string | null>`JSON_TYPE(${sql.ref('data_metadata')})`.as(
              'data_metadata_json_type'
            ),
            'status',
            'error_msg'
          ])
          .where('team_id', '=', scope.teamId)
          .where('dataset_id', '=', scope.datasetId)
          .where('_id', 'in', idChunk)
          .where((eb) =>
            batchPausedIds.length > 0
              ? eb.or([
                  sqlIndexedBinaryEq('status', 'error'),
                  eb.and([
                    eb('collection_id', 'in', batchPausedIds),
                    sqlIndexedBinaryEq('status', 'active')
                  ])
                ])
              : sqlIndexedBinaryEq('status', 'error')
          ),
        { colRef: 'collection_id', scope, deleting }
      );
      const rows = await qaQuery.execute();
      for (const row of rows) {
        const isError = row.status === 'error';
        const collectionPausedStatus = paused.statusById.get(row.collection_id);
        const isPausedActive = row.status === 'active' && collectionPausedStatus !== undefined;
        if (!isError && !isPausedActive) {
          continue;
        }
        rawByKey.set(`qa:${row._id}`, {
          _id: row._id,
          teamId: row.team_id,
          tmbId: row.tmb_id,
          datasetId: row.dataset_id,
          collectionId: row.collection_id,
          q: row.q ?? '',
          a: '',
          chunkIndex: row.chunk_index ?? 0,
          expireAt: EPOCH,
          lockTime: collectionPausedStatus !== undefined ? BLOCKED_LOCK_TIME : EPOCH,
          retryCount: 0,
          weight: 0,
          mode: TrainingModeEnum.qa,
          dataMetadata: decodeOceanBaseThreeStateJson(
            row.data_metadata,
            row.data_metadata_json_type
          ),
          indexes: [],
          ...(isError
            ? { errorMsg: row.error_msg ?? undefined }
            : { pausedStatus: collectionPausedStatus })
        });
      }
    }

    // 3. 分块回表复核 + 单条 LEFT JOIN 原子读取回退子索引（防止 updateContentAndIndexes 并发提交撕裂正文与索引）。
    for (const batch of chunkObjectsForBudget({
      items: chunkItems,
      fixedParams: fixedWithDeleting,
      estimateParams: () => 2
    })) {
      const idChunk = batch.map((item) => item._id);
      const batchPausedIds = Array.from(
        new Set(
          batch.map((item) => item.collectionId).filter((colId) => paused.pausedIdSet.has(colId))
        )
      );
      const chunkQuery = applyDeletingExclusion(
        executor
          .selectFrom(`${DATASET_DATAS_TABLE} as d`)
          .leftJoin(`${DATASET_DATA_INDEXES_TABLE} as idx`, (join) =>
            join
              .onRef('idx.dataset_data_id', '=', 'd._id')
              // 仅在 draft_indexes 为 SQL NULL 或 JSON null 且主表标记持有数组时读取子索引，匹配 Mongo $ifNull 语义。
              .on((eb) =>
                eb.or([
                  eb('d.draft_indexes', 'is', null),
                  sql<SqlBool>`JSON_TYPE(${sql.ref('d.draft_indexes')}) = 'NULL'`
                ])
              )
              .on('d.indexes_state', '=', DATASET_DATA_INDEXES_STATE_ARRAY)
          )
          .select([
            'd._id',
            'd.team_id',
            'd.tmb_id',
            'd.dataset_id',
            'd.collection_id',
            'd.q',
            'd.a',
            'd.image_id',
            'd.image_desc_map',
            sql<string | null>`JSON_TYPE(${sql.ref('d.image_desc_map')})`.as(
              'image_desc_map_json_type'
            ),
            'd.metadata',
            sql<string | null>`JSON_TYPE(${sql.ref('d.metadata')})`.as('metadata_json_type'),
            'd.draft_indexes',
            sql<string | null>`JSON_TYPE(${sql.ref('d.draft_indexes')})`.as(
              'draft_indexes_json_type'
            ),
            'd.indexes_state',
            'd.chunk_index',
            'd.index_status',
            'd.index_error',
            'd.index_error_msg',
            'd.training_index_size',
            'idx.seq as idx_seq',
            'idx.index_type as idx_type',
            'idx.index_text as idx_text'
          ])
          .where('d.team_id', '=', scope.teamId)
          .where('d.dataset_id', '=', scope.datasetId)
          .where('d._id', 'in', idChunk)
          .where((eb) => {
            const branches = [
              sqlIndexedBinaryIn('d.index_status', DATA_REBUILD_FAILED_STATUSES),
              eb.and([
                sqlIndexedBinaryIn('d.index_status', DATA_DOCUMENT_WORK_STATUSES),
                eb('d.index_error', '=', 1)
              ])
            ];
            if (batchPausedIds.length > 0) {
              branches.push(
                eb.and([
                  sqlIndexedBinaryIn('d.index_status', DATA_DOCUMENT_WORK_STATUSES),
                  eb.or([eb('d.index_error', 'is', null), eb('d.index_error', '!=', 1)]),
                  eb('d.collection_id', 'in', batchPausedIds)
                ])
              );
            }
            return eb.or(branches);
          }),
        { colRef: 'd.collection_id', scope, deleting }
      );
      const joinedRows = await chunkQuery
        .orderBy('d._id', 'asc')
        .orderBy('idx.seq', 'asc')
        .execute();

      const grouped = new Map<
        string,
        {
          row: (typeof joinedRows)[number];
          draftIndexes: unknown;
          childIndexes: Array<{ type: string; text: string }>;
        }
      >();
      for (const row of joinedRows) {
        let entry = grouped.get(row._id);
        if (entry === undefined) {
          entry = {
            row,
            draftIndexes: decodeOceanBaseThreeStateJson(
              row.draft_indexes,
              row.draft_indexes_json_type
            ),
            childIndexes: []
          };
          grouped.set(row._id, entry);
        }
        if (row.idx_seq !== null && row.idx_type !== null && row.idx_text !== null) {
          entry.childIndexes.push({ type: row.idx_type, text: row.idx_text });
        }
      }

      for (const { row, draftIndexes, childIndexes } of grouped.values()) {
        const mode = resolveDataMode(row.index_status);
        const isExplicitError =
          parseOceanBaseTinyIntBoolean(row.index_error) === true ||
          (row.index_status !== null && DATA_REBUILD_FAILED_STATUS_SET.has(row.index_status));
        const collectionPausedStatus = paused.statusById.get(row.collection_id);
        if (mode === null || (!isExplicitError && collectionPausedStatus === undefined)) {
          continue;
        }
        const indexes =
          draftIndexes !== undefined && draftIndexes !== null ? draftIndexes : childIndexes;
        rawByKey.set(`chunk:${row._id}`, {
          _id: row._id,
          teamId: row.team_id,
          tmbId: row.tmb_id,
          datasetId: row.dataset_id,
          collectionId: row.collection_id,
          dataId: row._id,
          q: row.q ?? '',
          a: row.a ?? '',
          imageId: row.image_id ?? undefined,
          imageDescMap: decodeOceanBaseThreeStateJson(
            row.image_desc_map,
            row.image_desc_map_json_type
          ),
          dataMetadata: decodeOceanBaseThreeStateJson(row.metadata, row.metadata_json_type),
          chunkIndex: row.chunk_index ?? 0,
          indexSize: row.training_index_size ?? undefined,
          expireAt: EPOCH,
          lockTime: collectionPausedStatus !== undefined ? BLOCKED_LOCK_TIME : EPOCH,
          retryCount: 0,
          weight: 0,
          mode,
          indexes,
          ...(isExplicitError
            ? { errorMsg: row.index_error_msg ?? '' }
            : { pausedStatus: collectionPausedStatus })
        });
      }
    }

    const orderedRawItems: Record<string, unknown>[] = [];
    for (const item of items) {
      const raw = rawByKey.get(`${item.source}:${item._id}`);
      if (raw !== undefined) {
        orderedRawItems.push(raw);
      }
    }
    const hydratedByKey = new Map<string, DatasetTrainingErrorItemDTO>();
    // 批量解析保留输入顺序并沿用 parseList Warn & Skip，避免逐条调用开销。
    for (const parsedItem of this.parseList(orderedRawItems)) {
      const source: ErrorSource =
        parsedItem.dataId !== undefined
          ? 'chunk'
          : parsedItem.mode === TrainingModeEnum.parse
            ? 'parse'
            : 'qa';
      hydratedByKey.set(`${source}:${parsedItem._id}`, parsedItem);
    }
    return hydratedByKey;
  }

  async getItemPage({
    scope,
    offset,
    limit,
    useReadReplica = true
  }: DatasetTrainingErrorPageInput): Promise<{
    items: DatasetTrainingErrorItemDTO[];
    total: number;
  }> {
    const executor = this.readDb({ useReadReplica });
    const resolved = this.resolveScopeIds(scope);
    if (resolved === null || !Number.isFinite(limit) || limit <= 0) {
      return { items: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 20,
      maxLimit: MAX_DATASET_TRAINING_ERROR_PAGE_LIMIT
    });

    const paused = await this.findPausedCollections({ executor, scope: resolved });
    const { summaries: pageSummaries, total } = await this.fetchRankedPageSummaries({
      executor,
      scope: resolved,
      paused,
      offset: safeOffset,
      limit: safeLimit
    });
    if (pageSummaries.length === 0) {
      return { items: [], total };
    }

    const hydratedByKey = await this.hydrateSummaryItems({
      executor,
      scope: resolved,
      items: pageSummaries,
      paused
    });
    const items = pageSummaries.flatMap((summary) => {
      const item = hydratedByKey.get(`${summary.source}:${summary._id}`);
      return item !== undefined ? [item] : [];
    });
    return { items, total };
  }

  /**
   * 按集合 `GROUP BY` + 键集流式 K 路归并分页选出目标集合，再仅拉取页内集合的前 `itemLimit` 项明细。
   * 内存占用与单集合异常总数解耦，严格有界于 `O(COLLECTION_GROUP_BATCH_SIZE + limit)`。
   */
  async getCollectionPage({
    scope,
    offset,
    limit,
    itemLimit,
    useReadReplica = true
  }: DatasetTrainingErrorCollectionPageInput): Promise<DatasetTrainingErrorCollectionPage> {
    const executor = this.readDb({ useReadReplica });
    const resolved = this.resolveScopeIds(scope);
    if (resolved === null || !Number.isFinite(limit) || limit <= 0) {
      return { list: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 20,
      maxLimit: MAX_DATASET_TRAINING_ERROR_PAGE_LIMIT
    });
    const safeItemLimit =
      Number.isFinite(itemLimit) && itemLimit > 0
        ? clampQueryLimit(itemLimit, {
            defaultLimit: 10,
            maxLimit: MAX_DATASET_TRAINING_ERROR_PAGE_LIMIT
          })
        : 0;
    const offsetOutOfRange = isQueryOffsetOutOfRange(safeOffset, safeLimit);

    const paused = await this.findPausedCollections({ executor, scope: resolved });
    const deleting = buildDeletingFilterContext(paused);
    const scopeChunks = chunkIdsForBudget({
      ids: resolved.collectionIds,
      fixedParams: QUERY_FIXED_PARAM_BUFFER + (deleting.inlineDeletingIds?.length ?? 0)
    });

    const selectedCollections: Array<{ collectionId: string; errorCount: number }> = [];
    let total = 0;

    for (const colChunk of scopeChunks) {
      // 传入 collectionIds 时仅合并落在当前分片的暂停集合，保证跨分片互斥且全局升序。
      const pausedIdsForScope =
        colChunk !== undefined
          ? colChunk.filter((id) => paused.pausedIdSet.has(id))
          : paused.pausedIds;
      const pausedChunks = chunkIdsForBudget({
        ids: pausedIdsForScope,
        fixedParams: PAUSED_QUERY_FIXED_PARAM_BUFFER
      }).filter((chunk): chunk is string[] => chunk !== undefined && chunk.length > 0);

      const streams: Array<{
        peek: () => Promise<CollectionCountRow | undefined>;
        consume: () => void;
      }> = [
        createKeysetCollectionStream(async (cursor) => {
          const rows = await this.applyParseErrorScope(
            executor.selectFrom(DATASET_COLLECTIONS_TABLE).select(['_id']),
            { scope: resolved, colChunk }
          )
            .$if(cursor !== undefined, (qb) => qb.where('_id', '>', cursor!))
            .orderBy('_id', 'asc')
            .limit(COLLECTION_GROUP_BATCH_SIZE)
            .execute();
          return rows.map((row) => ({ collectionId: row._id, count: 1 }));
        }),
        createKeysetCollectionStream(async (cursor) => {
          const rows = await this.applyQaErrorScope(
            executor
              .selectFrom(DATASET_QA_TRAININGS_TABLE)
              .select(['collection_id', sql<unknown>`COUNT(*)`.as('cnt')]),
            { scope: resolved, colChunk, deleting }
          )
            .$if(cursor !== undefined, (qb) => qb.where('collection_id', '>', cursor!))
            .groupBy('collection_id')
            .orderBy('collection_id', 'asc')
            .limit(COLLECTION_GROUP_BATCH_SIZE)
            .execute();
          return rows.map((row) => ({
            collectionId: row.collection_id,
            count: toSafeCount(row.cnt)
          }));
        }),
        createKeysetCollectionStream(async (cursor) => {
          const rows = await this.applyChunkErrorScope(
            executor
              .selectFrom(DATASET_DATAS_TABLE)
              .select(['collection_id', sql<unknown>`COUNT(*)`.as('cnt')]),
            {
              scope: resolved,
              colChunk,
              statuses: DATA_DOCUMENT_WORK_STATUSES,
              deleting
            }
          )
            .$if(cursor !== undefined, (qb) => qb.where('collection_id', '>', cursor!))
            .groupBy('collection_id')
            .orderBy('collection_id', 'asc')
            .limit(COLLECTION_GROUP_BATCH_SIZE)
            .execute();
          return rows.map((row) => ({
            collectionId: row.collection_id,
            count: toSafeCount(row.cnt)
          }));
        }),
        createKeysetCollectionStream(async (cursor) => {
          const rows = await this.applyChunkRebuildFailedScope(
            executor
              .selectFrom(DATASET_DATAS_TABLE)
              .select(['collection_id', sql<unknown>`COUNT(*)`.as('cnt')]),
            { scope: resolved, colChunk, deleting }
          )
            .$if(cursor !== undefined, (qb) => qb.where('collection_id', '>', cursor!))
            .groupBy('collection_id')
            .orderBy('collection_id', 'asc')
            .limit(COLLECTION_GROUP_BATCH_SIZE)
            .execute();
          return rows.map((row) => ({
            collectionId: row.collection_id,
            count: toSafeCount(row.cnt)
          }));
        })
      ];

      if (pausedIdsForScope.length > 0) {
        streams.push(
          createKeysetCollectionStream(async (cursor) => {
            const rows = await this.applyParsePausedScope(
              executor.selectFrom(DATASET_COLLECTIONS_TABLE).select(['_id']),
              { scope: resolved, colChunk }
            )
              .$if(cursor !== undefined, (qb) => qb.where('_id', '>', cursor!))
              .orderBy('_id', 'asc')
              .limit(COLLECTION_GROUP_BATCH_SIZE)
              .execute();
            return rows.map((row) => ({ collectionId: row._id, count: 1 }));
          })
        );
      }

      if (pausedChunks.length > 0) {
        streams.push(
          createChunkedCollectionStream({
            chunks: pausedChunks,
            fetchChunkBatch: async ({ chunk, cursor }) => {
              const rows = await this.applyQaPausedScope(
                executor
                  .selectFrom(DATASET_QA_TRAININGS_TABLE)
                  .select(['collection_id', sql<unknown>`COUNT(*)`.as('cnt')]),
                { scope: resolved, pausedChunk: chunk }
              )
                .$if(cursor !== undefined, (qb) => qb.where('collection_id', '>', cursor!))
                .groupBy('collection_id')
                .orderBy('collection_id', 'asc')
                .limit(COLLECTION_GROUP_BATCH_SIZE)
                .execute();
              return rows.map((row) => ({
                collectionId: row.collection_id,
                count: toSafeCount(row.cnt)
              }));
            }
          }),
          createChunkedCollectionStream({
            chunks: pausedChunks,
            fetchChunkBatch: async ({ chunk, cursor }) => {
              const rows = await this.applyChunkPausedScope(
                executor
                  .selectFrom(DATASET_DATAS_TABLE)
                  .select(['collection_id', sql<unknown>`COUNT(*)`.as('cnt')]),
                {
                  scope: resolved,
                  pausedChunk: chunk,
                  statuses: DATA_DOCUMENT_WORK_STATUSES
                }
              )
                .$if(cursor !== undefined, (qb) => qb.where('collection_id', '>', cursor!))
                .groupBy('collection_id')
                .orderBy('collection_id', 'asc')
                .limit(COLLECTION_GROUP_BATCH_SIZE)
                .execute();
              return rows.map((row) => ({
                collectionId: row.collection_id,
                count: toSafeCount(row.cnt)
              }));
            }
          })
        );
      }

      while (true) {
        const heads: Array<CollectionCountRow | undefined> = [];
        for (const stream of streams) {
          heads.push(await stream.peek());
        }
        let minCollectionId: string | undefined;
        for (const head of heads) {
          if (
            head !== undefined &&
            (minCollectionId === undefined ||
              compareOceanBaseUtf8(head.collectionId, minCollectionId) < 0)
          ) {
            minCollectionId = head.collectionId;
          }
        }
        if (minCollectionId === undefined) {
          break;
        }
        let errorCount = 0;
        for (let i = 0; i < heads.length; i += 1) {
          const head = heads[i];
          if (head !== undefined && head.collectionId === minCollectionId) {
            errorCount += head.count;
            streams[i]!.consume();
          }
        }
        if (!offsetOutOfRange && total >= safeOffset && selectedCollections.length < safeLimit) {
          selectedCollections.push({ collectionId: minCollectionId, errorCount });
        }
        total += 1;
      }
    }

    if (total === 0 || safeItemLimit === 0 || selectedCollections.length === 0) {
      return { list: [], total };
    }

    const pageCollectionIds = selectedCollections.map((entry) => entry.collectionId);
    const collectionRows: Array<{
      _id: string;
      name: string;
      type: string;
      file_id: string | null;
      raw_link: string | null;
      external_file_id: string | null;
      external_file_url: string | null;
      api_file_id: string | null;
    }> = [];
    for (const idChunk of chunkIdsForBudget({
      ids: pageCollectionIds,
      fixedParams: 8
    })) {
      if (idChunk === undefined || idChunk.length === 0) continue;
      const rows = await executor
        .selectFrom(DATASET_COLLECTIONS_TABLE)
        .select([
          '_id',
          'name',
          'type',
          'file_id',
          'raw_link',
          'external_file_id',
          'external_file_url',
          'api_file_id'
        ])
        .where('team_id', '=', resolved.teamId)
        .where('dataset_id', '=', resolved.datasetId)
        .where('_id', 'in', idChunk)
        .where(sqlBinaryNotEquals('type', DatasetCollectionTypeEnum.folder))
        .execute();
      collectionRows.push(...rows);
    }

    const collectionMap = new Map(
      this.parseList(
        collectionRows.map((row) => ({
          _id: row._id,
          name: row.name,
          type: row.type,
          fileId: row.file_id,
          rawLink: row.raw_link,
          externalFileId: row.external_file_id,
          externalFileUrl: row.external_file_url,
          apiFileId: row.api_file_id
        })),
        DatasetTrainingErrorCollectionReadSchema
      ).map((collection) => [collection._id, collection])
    );

    const list: DatasetTrainingErrorCollectionPage['list'] = [];
    for (const { collectionId, errorCount } of selectedCollections) {
      const collection = collectionMap.get(collectionId);
      if (collection === undefined) {
        continue;
      }
      const colStatus = paused.statusById.get(collectionId);
      const colPaused: PausedCollections = {
        deletingIds: [],
        deletingIdSet: new Set(),
        pausedIds: colStatus !== undefined ? [collectionId] : [],
        pausedIdSet: colStatus !== undefined ? new Set([collectionId]) : new Set(),
        statusById: colStatus !== undefined ? new Map([[collectionId, colStatus]]) : new Map()
      };
      const colScope: ResolvedScope = {
        teamId: resolved.teamId,
        datasetId: resolved.datasetId,
        collectionIds: [collectionId]
      };
      const { summaries: previewSummaries } = await this.fetchRankedPageSummaries({
        executor,
        scope: colScope,
        paused: colPaused,
        offset: 0,
        limit: safeItemLimit
      });
      if (previewSummaries.length === 0) {
        continue;
      }
      const hydratedByKey = await this.hydrateSummaryItems({
        executor,
        scope: colScope,
        items: previewSummaries,
        paused: colPaused
      });
      const items = previewSummaries.flatMap((summary) => {
        const item = hydratedByKey.get(`${summary.source}:${summary._id}`);
        return item !== undefined ? [item] : [];
      });
      if (items.length === 0) {
        continue;
      }
      list.push({ collection, items, errorCount });
    }

    return { list, total };
  }
}
