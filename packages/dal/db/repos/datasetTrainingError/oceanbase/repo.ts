import { sql, type RawBuilder, type SqlBool } from 'kysely';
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
const COLLECTION_GROUP_BATCH_SIZE = 200;
const ITEM_MERGE_DEFAULT_BATCH_SIZE = 64;
const ITEM_MERGE_MAX_BATCH_SIZE = 200;
const PARSE_FIXED_PARAM_BUFFER = 64;
const QA_FIXED_PARAM_BUFFER = 64;
const CHUNK_FIXED_PARAM_BUFFER = 128;
const HYDRATE_FIXED_PARAM_BUFFER = 96;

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

type ErrorSource = 'parse' | 'qa' | 'chunk';

type TrainingErrorSummaryItem = {
  source: ErrorSource;
  _id: string;
  modeRank: number;
  chunkIndex: number;
};

type CollectionCountRow = {
  collectionId: string;
  count: number;
};

type RankBucket = 0 | 1 | 2 | 3 | 4 | 5;

type BucketCountMap = Record<RankBucket, number>;

type RankPartitionDescriptor = {
  kind: ErrorSource;
  colChunk?: string[];
};

type SourceCountSummary = {
  total: number;
  bucketCounts: BucketCountMap;
  nonEmptyChunks: Record<ErrorSource, Array<string[] | undefined>>;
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
const DATA_RANK5_ALL_STATUSES = [...DATA_RANK5_WORK_STATUSES, ...DATA_REBUILD_FAILED_STATUSES];

const getChunkStatusesForRank = (rank: 1 | 3 | 4 | 5): string[] => {
  if (rank === 1) return [DatasetDataIndexStageEnum.imageParse];
  if (rank === 3) return [DatasetDataIndexStageEnum.image];
  if (rank === 4) return [DatasetDataIndexStageEnum.auto];
  return DATA_RANK5_WORK_STATUSES;
};

const getChunkStatusesAfterRank = (rank: number): string[] => {
  const ranks: Array<1 | 3 | 4 | 5> = [1, 3, 4, 5];
  return ranks.filter((r) => r > rank).flatMap((r) => getChunkStatusesForRank(r));
};

const buildChunkModeRankExpr = () =>
  sql<number>`CASE
    WHEN ${sqlBinaryEq('dd.index_status', DatasetDataIndexStageEnum.imageParse)} THEN 1
    WHEN ${sqlBinaryEq('dd.index_status', DatasetDataIndexStageEnum.image)} THEN 3
    WHEN ${sqlBinaryEq('dd.index_status', DatasetDataIndexStageEnum.auto)} THEN 4
    ELSE 5
  END`;

/** 构造可命中 `(index_status, ...)` 复合索引的分块 `(mode_rank, chunk_index, _id)` 续页谓词。 */
const buildChunkRankCursorSql = ({
  cursor
}: {
  cursor: TrainingErrorSummaryItem;
}): RawBuilder<SqlBool> => {
  const compositeCursor = buildCompositeItemCursorSql({ alias: 'dd', lastItem: cursor })!;
  const targetRank = (
    cursor.modeRank === 1 || cursor.modeRank === 3 || cursor.modeRank === 4 ? cursor.modeRank : 5
  ) as 1 | 3 | 4 | 5;
  const eqCond = sql<SqlBool>`(${sqlIndexedBinaryIn('dd.index_status', getChunkStatusesForRank(targetRank))} AND ${compositeCursor})`;
  const gtStatuses = getChunkStatusesAfterRank(targetRank);
  if (gtStatuses.length === 0) {
    return eqCond;
  }
  return sql<SqlBool>`(${sqlIndexedBinaryIn('dd.index_status', gtStatuses)} OR ${eqCond})`;
};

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

const getPausedCollectionStatus = (raw: string | null): string | undefined =>
  raw !== null && PAUSED_TRAINING_STATUS_SET.has(raw) ? raw : undefined;

const buildCompositeItemCursorSql = ({
  alias,
  lastItem
}: {
  alias: 'qa' | 'dd';
  lastItem: TrainingErrorSummaryItem | undefined;
}): RawBuilder<SqlBool> | undefined => {
  if (lastItem === undefined) {
    return undefined;
  }
  const chunkIndexRef = sql.ref(`${alias}.chunk_index`);
  const idRef = sql.ref(`${alias}._id`);
  return sql<SqlBool>`(COALESCE(${chunkIndexRef}, 0) > ${lastItem.chunkIndex} OR (COALESCE(${chunkIndexRef}, 0) = ${lastItem.chunkIndex} AND ${idRef} > ${lastItem._id}))`;
};

const buildCollectionIdInCond = ({
  column,
  colChunk
}: {
  column: string;
  colChunk: readonly string[] | undefined;
}): RawBuilder<SqlBool> | undefined => {
  if (colChunk === undefined) {
    return undefined;
  }
  return sql<SqlBool>`${sql.ref(column)} IN (${sql.join(colChunk)})`;
};

const joinWhereAnd = (conditions: ReadonlyArray<RawBuilder<SqlBool> | undefined>) =>
  sql.join(
    conditions.filter((cond): cond is RawBuilder<SqlBool> => cond !== undefined),
    sql` AND `
  );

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
  chunks: ReadonlyArray<string[] | undefined>;
  fetchChunkBatch: (params: {
    colChunk: string[] | undefined;
    cursor: string | undefined;
  }) => Promise<CollectionCountRow[]>;
}) => {
  let chunkIndex = 0;
  let currentStream: ReturnType<typeof createKeysetCollectionStream> | undefined;

  return {
    async peek(): Promise<CollectionCountRow | undefined> {
      while (chunkIndex < chunks.length) {
        if (currentStream === undefined) {
          const colChunk = chunks[chunkIndex];
          currentStream = createKeysetCollectionStream((cursor) =>
            fetchChunkBatch({ colChunk, cursor })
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

/** 构造 `dataset_collections` 解析异常与暂停阻塞的单一快照条件（可互转状态同语句判定）。 */
const buildParseEligibleWhere = ({
  scope,
  colChunk,
  afterId
}: {
  scope: ResolvedScope;
  colChunk?: readonly string[];
  afterId?: string;
}) =>
  joinWhereAnd([
    sql<SqlBool>`\`team_id\` = ${scope.teamId}`,
    sql<SqlBool>`\`dataset_id\` = ${scope.datasetId}`,
    sql<SqlBool>`\`delete_time\` IS NULL`,
    buildCollectionIdInCond({ column: '_id', colChunk }),
    afterId !== undefined ? sql<SqlBool>`\`_id\` > ${afterId}` : undefined,
    sql<SqlBool>`(${sqlIndexedBinaryEq('training_parse_status', 'error')} OR (${sqlIndexedBinaryIn('training_status', PAUSED_TRAINING_STATUSES)} AND ${sqlIndexedBinaryEq('training_parse_status', 'active')}))`
  ]);

/**
 * 构造 `dataset_qa_trainings` 单条 `UNION` 派生表（误差与暂停分支共享单语句 MVCC 快照）：
 * - 误差分支从 `dataset_qa_trainings` `LEFT JOIN` 同范围 `dataset_collections`，在 `WHERE` 中以 `dc.delete_time IS NULL` 排除已软删父行（保留缺失父行的历史残留显式失败，匹配 Mongo 1:1）；
 * - 暂停分支用 `STRAIGHT_JOIN` 从 `fg_dc_team_ds_train` 驱动，要求存在未软删且处于暂停态的父集合，避免无暂停文档时扫描海量活跃 QA 行；
 * - 跨批零内存留存软删或暂停集合 ID 列表。
 */
const buildQaUnionSubquery = ({
  scope,
  colChunk,
  selectColumns,
  cursor,
  afterCollectionId,
  branchLimit,
  orderByChunk = false
}: {
  scope: ResolvedScope;
  colChunk?: readonly string[];
  selectColumns: RawBuilder<unknown>;
  cursor?: TrainingErrorSummaryItem;
  afterCollectionId?: string;
  branchLimit?: number;
  orderByChunk?: boolean;
}) => {
  const cursorCond = buildCompositeItemCursorSql({ alias: 'qa', lastItem: cursor });
  const orderSql = orderByChunk
    ? sql` ORDER BY COALESCE(\`qa\`.\`chunk_index\`, 0) ASC, \`qa\`.\`_id\` ASC`
    : sql``;
  const limitSql = branchLimit !== undefined ? sql` LIMIT ${branchLimit}` : sql``;
  const orderAndLimit = sql`${orderSql}${limitSql}`;

  const errorWhere = joinWhereAnd([
    sql<SqlBool>`\`qa\`.\`team_id\` = ${scope.teamId}`,
    sql<SqlBool>`\`qa\`.\`dataset_id\` = ${scope.datasetId}`,
    sqlIndexedBinaryEq('qa.status', 'error'),
    // 软删排除放在 WHERE 配合 LEFT JOIN：已软删父行被排除，缺失父行的历史残留显式失败仍保留（匹配 Mongo $nin deletingIds）。
    sql<SqlBool>`\`dc\`.\`delete_time\` IS NULL`,
    buildCollectionIdInCond({ column: 'qa.collection_id', colChunk }),
    afterCollectionId !== undefined
      ? sql<SqlBool>`\`qa\`.\`collection_id\` > ${afterCollectionId}`
      : undefined,
    cursorCond
  ]);

  const pausedWhere = joinWhereAnd([
    sql<SqlBool>`\`dc\`.\`team_id\` = ${scope.teamId}`,
    sql<SqlBool>`\`dc\`.\`dataset_id\` = ${scope.datasetId}`,
    sql<SqlBool>`\`dc\`.\`delete_time\` IS NULL`,
    sqlIndexedBinaryIn('dc.training_status', PAUSED_TRAINING_STATUSES),
    buildCollectionIdInCond({ column: 'dc._id', colChunk }),
    afterCollectionId !== undefined
      ? sql<SqlBool>`\`dc\`.\`_id\` > ${afterCollectionId}`
      : undefined,
    cursorCond
  ]);

  return sql`(
    (SELECT ${selectColumns}
     FROM ${sql.table(DATASET_QA_TRAININGS_TABLE)} AS \`qa\`
     LEFT JOIN ${sql.table(DATASET_COLLECTIONS_TABLE)} AS \`dc\`
       ON \`dc\`.\`_id\` = \`qa\`.\`collection_id\`
      AND \`dc\`.\`team_id\` = ${scope.teamId}
      AND \`dc\`.\`dataset_id\` = ${scope.datasetId}
     WHERE ${errorWhere}${orderAndLimit})
    UNION
    (SELECT ${selectColumns}
     FROM ${sql.table(DATASET_COLLECTIONS_TABLE)} AS \`dc\`
     STRAIGHT_JOIN ${sql.table(DATASET_QA_TRAININGS_TABLE)} AS \`qa\`
       ON \`qa\`.\`team_id\` = ${scope.teamId}
      AND \`qa\`.\`dataset_id\` = ${scope.datasetId}
      AND \`qa\`.\`collection_id\` = \`dc\`.\`_id\`
      AND ${sqlIndexedBinaryEq('qa.status', 'active')}
     WHERE ${pausedWhere}${orderAndLimit})
  )`;
};

/**
 * 构造 `dataset_datas` 单条 `UNION` 派生表（显式错误、重建失败与暂停阻塞，覆盖全部 rank 1/3/4/5）：
 * - 暂停分支用 `STRAIGHT_JOIN` 从 `fg_dc_team_ds_train` 驱动，避免无暂停文档时扫描海量活跃分块行；
 * - 同一分块即使并发从 `imageParse`（rank 1）推进到 `auto`/`index`（rank 4/5）并清错，也不会重复占槽或双计。
 */
const buildChunkUnionSubquery = ({
  scope,
  colChunk,
  selectColumns,
  includeModeRank = false,
  cursor,
  afterCollectionId,
  branchLimit,
  orderByChunk = false
}: {
  scope: ResolvedScope;
  colChunk?: readonly string[];
  selectColumns: RawBuilder<unknown>;
  includeModeRank?: boolean;
  cursor?: TrainingErrorSummaryItem;
  afterCollectionId?: string;
  branchLimit?: number;
  orderByChunk?: boolean;
}) => {
  const workStatusCond =
    cursor !== undefined
      ? buildChunkRankCursorSql({ cursor })
      : sqlIndexedBinaryIn('dd.index_status', DATA_DOCUMENT_WORK_STATUSES);
  const rebuildCursorCond =
    cursor !== undefined && cursor.modeRank === 5
      ? buildCompositeItemCursorSql({ alias: 'dd', lastItem: cursor })
      : undefined;
  const workSelectCols = includeModeRank
    ? sql`${selectColumns}, ${buildChunkModeRankExpr()} AS \`mode_rank\``
    : selectColumns;
  const rebuildSelectCols = includeModeRank
    ? sql`${selectColumns}, 5 AS \`mode_rank\``
    : selectColumns;
  const limitSql = branchLimit !== undefined ? sql` LIMIT ${branchLimit}` : sql``;
  const workOrderAndLimit = orderByChunk
    ? sql` ORDER BY \`mode_rank\` ASC, COALESCE(\`dd\`.\`chunk_index\`, 0) ASC, \`dd\`.\`_id\` ASC${limitSql}`
    : limitSql;
  const rebuildOrderAndLimit = orderByChunk
    ? sql` ORDER BY COALESCE(\`dd\`.\`chunk_index\`, 0) ASC, \`dd\`.\`_id\` ASC${limitSql}`
    : limitSql;

  const errWhere = joinWhereAnd([
    sql<SqlBool>`\`dd\`.\`team_id\` = ${scope.teamId}`,
    sql<SqlBool>`\`dd\`.\`dataset_id\` = ${scope.datasetId}`,
    sql<SqlBool>`\`dd\`.\`index_error\` = 1`,
    workStatusCond,
    sql<SqlBool>`\`dc\`.\`delete_time\` IS NULL`,
    buildCollectionIdInCond({ column: 'dd.collection_id', colChunk }),
    afterCollectionId !== undefined
      ? sql<SqlBool>`\`dd\`.\`collection_id\` > ${afterCollectionId}`
      : undefined
  ]);

  const rebuildWhere = joinWhereAnd([
    sql<SqlBool>`\`dd\`.\`team_id\` = ${scope.teamId}`,
    sql<SqlBool>`\`dd\`.\`dataset_id\` = ${scope.datasetId}`,
    sqlIndexedBinaryIn('dd.index_status', DATA_REBUILD_FAILED_STATUSES),
    sql<SqlBool>`\`dc\`.\`delete_time\` IS NULL`,
    buildCollectionIdInCond({ column: 'dd.collection_id', colChunk }),
    afterCollectionId !== undefined
      ? sql<SqlBool>`\`dd\`.\`collection_id\` > ${afterCollectionId}`
      : undefined,
    rebuildCursorCond
  ]);

  const pausedWhere = joinWhereAnd([
    sql<SqlBool>`\`dc\`.\`team_id\` = ${scope.teamId}`,
    sql<SqlBool>`\`dc\`.\`dataset_id\` = ${scope.datasetId}`,
    sql<SqlBool>`\`dc\`.\`delete_time\` IS NULL`,
    sqlIndexedBinaryIn('dc.training_status', PAUSED_TRAINING_STATUSES),
    buildCollectionIdInCond({ column: 'dc._id', colChunk }),
    afterCollectionId !== undefined
      ? sql<SqlBool>`\`dc\`.\`_id\` > ${afterCollectionId}`
      : undefined
  ]);

  return sql`(
    (SELECT ${workSelectCols}
     FROM ${sql.table(DATASET_DATAS_TABLE)} AS \`dd\`
     LEFT JOIN ${sql.table(DATASET_COLLECTIONS_TABLE)} AS \`dc\`
       ON \`dc\`.\`_id\` = \`dd\`.\`collection_id\`
      AND \`dc\`.\`team_id\` = ${scope.teamId}
      AND \`dc\`.\`dataset_id\` = ${scope.datasetId}
     WHERE ${errWhere}${workOrderAndLimit})
    UNION
    (SELECT ${rebuildSelectCols}
     FROM ${sql.table(DATASET_DATAS_TABLE)} AS \`dd\`
     LEFT JOIN ${sql.table(DATASET_COLLECTIONS_TABLE)} AS \`dc\`
       ON \`dc\`.\`_id\` = \`dd\`.\`collection_id\`
      AND \`dc\`.\`team_id\` = ${scope.teamId}
      AND \`dc\`.\`dataset_id\` = ${scope.datasetId}
     WHERE ${rebuildWhere}${rebuildOrderAndLimit})
    UNION
    (SELECT ${workSelectCols}
     FROM ${sql.table(DATASET_COLLECTIONS_TABLE)} AS \`dc\`
     STRAIGHT_JOIN ${sql.table(DATASET_DATAS_TABLE)} AS \`dd\`
       ON \`dd\`.\`team_id\` = ${scope.teamId}
      AND \`dd\`.\`dataset_id\` = ${scope.datasetId}
      AND \`dd\`.\`collection_id\` = \`dc\`.\`_id\`
      AND ${workStatusCond}
      AND (\`dd\`.\`index_error\` IS NULL OR \`dd\`.\`index_error\` != 1)
     WHERE ${pausedWhere}${workOrderAndLimit})
  )`;
};

/**
 * 跨集合训练异常只读 CQRS 视图的 OceanBase（Kysely + mysql2）仓储实现。
 *
 * - 软删排除与暂停判定全程下推 SQL（显式失败 `LEFT JOIN` + `WHERE dc.delete_time IS NULL`，暂停分支 `STRAIGHT_JOIN` `dataset_collections`），零跨批集合 ID 内存留存；
 * - 同一来源的可互转状态（失败 / 暂停 / 重建失败）通过单条 `UNION` 在同一语句 MVCC 快照内完成计数、分组与选页，消除并发重复占槽与双计；
 * - 分块回表经单条 `LEFT JOIN dataset_data_indexes` 在同一快照还原正文与索引，并复用 `sqlIndexedBinaryEq` / `sqlIndexedBinaryIn` NO-PAD 谓词。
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

  private buildScopeChunks(scope: ResolvedScope) {
    return {
      parseChunks: chunkIdsForBudget({
        ids: scope.collectionIds,
        fixedParams: PARSE_FIXED_PARAM_BUFFER
      }),
      // QA UNION 的两分支各引用一次 colChunk（2 参数/ID），chunk UNION 的三分支各引用一次（3 参数/ID）。
      qaChunks: chunkIdsForBudget({
        ids: scope.collectionIds,
        fixedParams: QA_FIXED_PARAM_BUFFER,
        estimateParams: () => 2
      }),
      chunkChunks: chunkIdsForBudget({
        ids: scope.collectionIds,
        fixedParams: CHUNK_FIXED_PARAM_BUFFER,
        estimateParams: () => 3
      })
    };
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

    const { parseChunks, qaChunks, chunkChunks } = this.buildScopeChunks(resolved);

    // 1. 解析错误与暂停阻塞的活跃解析任务。
    for (const colChunk of parseChunks) {
      const parseRes = await sql<{ _id: string }>`
        SELECT \`_id\`
        FROM ${sql.table(DATASET_COLLECTIONS_TABLE)}
        WHERE ${buildParseEligibleWhere({ scope: resolved, colChunk })}
        LIMIT 1
      `.execute(executor);
      if (parseRes.rows.length > 0) {
        return true;
      }
    }

    // 2. QA 失败项与暂停阻塞项（单语句 UNION，各分支 LIMIT 1）。
    for (const colChunk of qaChunks) {
      const unionSubquery = buildQaUnionSubquery({
        scope: resolved,
        colChunk,
        selectColumns: sql`\`qa\`.\`_id\``,
        branchLimit: 1
      });
      const qaRes = await sql<{ _id: string }>`
        SELECT \`t\`.\`_id\`
        FROM ${unionSubquery} AS \`t\`
        LIMIT 1
      `.execute(executor);
      if (qaRes.rows.length > 0) {
        return true;
      }
    }

    // 3. 分块显式失败、重建失败与暂停阻塞项（单语句 UNION，各分支 LIMIT 1）。
    for (const colChunk of chunkChunks) {
      const unionSubquery = buildChunkUnionSubquery({
        scope: resolved,
        colChunk,
        selectColumns: sql`\`dd\`.\`_id\``,
        branchLimit: 1
      });
      const chunkRes = await sql<{ _id: string }>`
        SELECT \`t\`.\`_id\`
        FROM ${unionSubquery} AS \`t\`
        LIMIT 1
      `.execute(executor);
      if (chunkRes.rows.length > 0) {
        return true;
      }
    }

    return false;
  }

  /** 按 `modeRank` 桶在 SQL 单语句快照内精确计数，返回总数与各来源非空分片（供选页跳过空分片与越界桶）。 */
  private async countBucketPartitions({
    executor,
    scope
  }: {
    executor: QueryExecutor;
    scope: ResolvedScope;
  }): Promise<SourceCountSummary> {
    const { parseChunks, qaChunks, chunkChunks } = this.buildScopeChunks(scope);
    const bucketCounts: BucketCountMap = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    const nonEmptyChunks: Record<ErrorSource, Array<string[] | undefined>> = {
      parse: [],
      qa: [],
      chunk: []
    };

    for (const colChunk of parseChunks) {
      const res = await sql<{ cnt: unknown }>`
        SELECT COUNT(*) AS \`cnt\`
        FROM ${sql.table(DATASET_COLLECTIONS_TABLE)}
        WHERE ${buildParseEligibleWhere({ scope, colChunk })}
      `.execute(executor);
      const count = toSafeCount(res.rows[0]?.cnt);
      if (count > 0) {
        bucketCounts[0] += count;
        nonEmptyChunks.parse.push(colChunk);
      }
    }

    for (const colChunk of qaChunks) {
      const unionSubquery = buildQaUnionSubquery({
        scope,
        colChunk,
        selectColumns: sql`\`qa\`.\`_id\``
      });
      const res = await sql<{ cnt: unknown }>`
        SELECT COUNT(*) AS \`cnt\`
        FROM ${unionSubquery} AS \`t\`
      `.execute(executor);
      const count = toSafeCount(res.rows[0]?.cnt);
      if (count > 0) {
        bucketCounts[2] += count;
        nonEmptyChunks.qa.push(colChunk);
      }
    }

    for (const colChunk of chunkChunks) {
      const unionSubquery = buildChunkUnionSubquery({
        scope,
        colChunk,
        selectColumns: sql`\`dd\`.\`_id\`, \`dd\`.\`index_status\``
      });
      const res = await sql<{ r1: unknown; r3: unknown; r4: unknown; r5: unknown }>`
        SELECT
          COALESCE(SUM(CASE WHEN ${sqlBinaryEq('t.index_status', DatasetDataIndexStageEnum.imageParse)} THEN 1 ELSE 0 END), 0) AS \`r1\`,
          COALESCE(SUM(CASE WHEN ${sqlBinaryEq('t.index_status', DatasetDataIndexStageEnum.image)} THEN 1 ELSE 0 END), 0) AS \`r3\`,
          COALESCE(SUM(CASE WHEN ${sqlBinaryEq('t.index_status', DatasetDataIndexStageEnum.auto)} THEN 1 ELSE 0 END), 0) AS \`r4\`,
          COALESCE(SUM(CASE WHEN ${sqlBinaryIn('t.index_status', DATA_RANK5_ALL_STATUSES)} THEN 1 ELSE 0 END), 0) AS \`r5\`
        FROM ${unionSubquery} AS \`t\`
      `.execute(executor);
      const row = res.rows[0];
      const chunkCounts: ChunkRankBuckets = {
        r1: toSafeCount(row?.r1),
        r3: toSafeCount(row?.r3),
        r4: toSafeCount(row?.r4),
        r5: toSafeCount(row?.r5)
      };
      if (chunkCounts.r1 + chunkCounts.r3 + chunkCounts.r4 + chunkCounts.r5 > 0) {
        bucketCounts[1] += chunkCounts.r1;
        bucketCounts[3] += chunkCounts.r3;
        bucketCounts[4] += chunkCounts.r4;
        bucketCounts[5] += chunkCounts.r5;
        nonEmptyChunks.chunk.push(colChunk);
      }
    }

    const total =
      bucketCounts[0] +
      bucketCounts[1] +
      bucketCounts[2] +
      bucketCounts[3] +
      bucketCounts[4] +
      bucketCounts[5];
    return { total, bucketCounts, nonEmptyChunks };
  }

  private async fetchPartitionSummarySlice({
    executor,
    scope,
    partition,
    lastItem,
    offset = 0,
    limit
  }: {
    executor: QueryExecutor;
    scope: ResolvedScope;
    partition: RankPartitionDescriptor;
    lastItem?: TrainingErrorSummaryItem;
    offset?: number;
    limit: number;
  }): Promise<TrainingErrorSummaryItem[]> {
    if (limit <= 0) {
      return [];
    }
    const useOffset = offset > 0;
    const branchLimit = offset + limit;
    const offsetSql = useOffset ? sql` OFFSET ${offset}` : sql``;

    if (partition.kind === 'parse') {
      const res = await sql<{ _id: string }>`
        SELECT \`_id\`
        FROM ${sql.table(DATASET_COLLECTIONS_TABLE)}
        WHERE ${buildParseEligibleWhere({
          scope,
          colChunk: partition.colChunk,
          afterId: lastItem?._id
        })}
        ORDER BY \`_id\` ASC
        LIMIT ${limit}${offsetSql}
      `.execute(executor);
      return res.rows.map((row) => ({
        source: 'parse',
        _id: row._id,
        modeRank: trainingModeRankMap[TrainingModeEnum.parse],
        chunkIndex: 0
      }));
    }

    if (partition.kind === 'qa') {
      const unionSubquery = buildQaUnionSubquery({
        scope,
        colChunk: partition.colChunk,
        selectColumns: sql`\`qa\`.\`_id\`, \`qa\`.\`chunk_index\``,
        cursor: lastItem,
        branchLimit,
        orderByChunk: true
      });
      const res = await sql<{ _id: string; chunk_index: number | null }>`
        SELECT \`t\`.\`_id\`, \`t\`.\`chunk_index\`
        FROM ${unionSubquery} AS \`t\`
        ORDER BY COALESCE(\`t\`.\`chunk_index\`, 0) ASC, \`t\`.\`_id\` ASC
        LIMIT ${limit}${offsetSql}
      `.execute(executor);
      return res.rows.map((row) => ({
        source: 'qa',
        _id: row._id,
        modeRank: trainingModeRankMap[TrainingModeEnum.qa],
        chunkIndex: row.chunk_index ?? 0
      }));
    }

    const unionSubquery = buildChunkUnionSubquery({
      scope,
      colChunk: partition.colChunk,
      selectColumns: sql`\`dd\`.\`_id\`, \`dd\`.\`index_status\`, \`dd\`.\`chunk_index\``,
      includeModeRank: true,
      cursor: lastItem,
      branchLimit,
      orderByChunk: true
    });
    const res = await sql<{
      _id: string;
      index_status: string | null;
      chunk_index: number | null;
      mode_rank: number;
    }>`
      SELECT \`t\`.\`_id\`, \`t\`.\`index_status\`, \`t\`.\`chunk_index\`, \`t\`.\`mode_rank\`
      FROM ${unionSubquery} AS \`t\`
      ORDER BY \`t\`.\`mode_rank\` ASC, COALESCE(\`t\`.\`chunk_index\`, 0) ASC, \`t\`.\`_id\` ASC
      LIMIT ${limit}${offsetSql}
    `.execute(executor);
    return res.rows.map((row) => ({
      source: 'chunk',
      _id: row._id,
      modeRank: getTrainingModeRank(resolveDataMode(row.index_status)),
      chunkIndex: row.chunk_index ?? 0
    }));
  }

  private async fetchSourceSlice({
    executor,
    scope,
    kind,
    chunks,
    offset,
    limit
  }: {
    executor: QueryExecutor;
    scope: ResolvedScope;
    kind: ErrorSource;
    chunks: ReadonlyArray<string[] | undefined>;
    offset: number;
    limit: number;
  }): Promise<TrainingErrorSummaryItem[]> {
    if (chunks.length === 0 || limit <= 0) {
      return [];
    }
    if (chunks.length === 1) {
      return this.fetchPartitionSummarySlice({
        executor,
        scope,
        partition: { kind, colChunk: chunks[0] },
        offset,
        limit
      });
    }
    // 仅在同一来源跨多个互斥 colChunk 分片时执行有界 K 路键集归并，首页批大小严格收敛为 limit。
    const batchSize =
      offset === 0
        ? limit
        : Math.min(Math.max(limit, ITEM_MERGE_DEFAULT_BATCH_SIZE), ITEM_MERGE_MAX_BATCH_SIZE);
    return mergeSortedPartitionWindow({
      partitions: chunks.map((colChunk): RankPartitionDescriptor => ({ kind, colChunk })),
      offset,
      limit,
      batchSize,
      compare: compareSummaryItems,
      fetchBatch: ({ partition, lastItem, limit: batchLimit }) =>
        this.fetchPartitionSummarySlice({
          executor,
          scope,
          partition,
          lastItem,
          limit: batchLimit
        })
    });
  }

  /**
   * 按来源单语句快照选页：`dataset_datas` 的 rank 1/3/4/5 合并为单次连续切片查询，
   * 避免暂停态 `imageParse`（rank 1）并发推进到 `auto`/`index`（rank 4/5）时重复占槽或挤出后续项。
   */
  private async fetchRankedPageSummaries({
    executor,
    scope,
    offset,
    limit
  }: {
    executor: QueryExecutor;
    scope: ResolvedScope;
    offset: number;
    limit: number;
  }): Promise<{ summaries: TrainingErrorSummaryItem[]; total: number }> {
    const { total, bucketCounts, nonEmptyChunks } = await this.countBucketPartitions({
      executor,
      scope
    });
    if (total === 0 || offset >= total || isQueryOffsetOutOfRange(offset, limit)) {
      return { summaries: [], total };
    }

    const c0 = bucketCounts[0];
    const c1 = bucketCounts[1];
    const c2 = bucketCounts[2];
    const c345 = bucketCounts[3] + bucketCounts[4] + bucketCounts[5];
    const sliceRange = (start: number, length: number) => {
      const winStart = Math.max(offset, start);
      const winEnd = Math.min(offset + limit, start + length);
      return winEnd > winStart
        ? { localOffset: winStart - start, localLimit: winEnd - winStart }
        : undefined;
    };

    const parseSlice = sliceRange(0, c0);
    const chunkR1Slice = sliceRange(c0, c1);
    const qaSlice = sliceRange(c0 + c1, c2);
    const chunkR345Slice = sliceRange(c0 + c1 + c2, c345);
    const chunkSlice =
      chunkR1Slice !== undefined && chunkR345Slice !== undefined
        ? {
            localOffset: chunkR1Slice.localOffset,
            localLimit: chunkR1Slice.localLimit + chunkR345Slice.localLimit
          }
        : chunkR1Slice !== undefined
          ? chunkR1Slice
          : chunkR345Slice !== undefined
            ? {
                localOffset: c1 + chunkR345Slice.localOffset,
                localLimit: chunkR345Slice.localLimit
              }
            : undefined;

    const summaries: TrainingErrorSummaryItem[] = [];
    if (parseSlice !== undefined) {
      summaries.push(
        ...(await this.fetchSourceSlice({
          executor,
          scope,
          kind: 'parse',
          chunks: nonEmptyChunks.parse,
          offset: parseSlice.localOffset,
          limit: parseSlice.localLimit
        }))
      );
    }
    if (qaSlice !== undefined) {
      summaries.push(
        ...(await this.fetchSourceSlice({
          executor,
          scope,
          kind: 'qa',
          chunks: nonEmptyChunks.qa,
          offset: qaSlice.localOffset,
          limit: qaSlice.localLimit
        }))
      );
    }
    if (chunkSlice !== undefined) {
      summaries.push(
        ...(await this.fetchSourceSlice({
          executor,
          scope,
          kind: 'chunk',
          chunks: nonEmptyChunks.chunk,
          offset: chunkSlice.localOffset,
          limit: chunkSlice.localLimit
        }))
      );
    }

    summaries.sort(compareSummaryItems);
    return { summaries: summaries.slice(0, limit), total };
  }

  /** 单集合预览最多查询 3 个来源（parse / qa / 全 rank 合并 chunk），取满 `limit` 后按全局顺序截断。 */
  private async fetchCollectionPreviewSummaries({
    executor,
    scope,
    collectionId,
    limit
  }: {
    executor: QueryExecutor;
    scope: ResolvedScope;
    collectionId: string;
    limit: number;
  }): Promise<TrainingErrorSummaryItem[]> {
    const colScope: ResolvedScope = {
      teamId: scope.teamId,
      datasetId: scope.datasetId,
      collectionIds: [collectionId]
    };
    const parseRows = await this.fetchPartitionSummarySlice({
      executor,
      scope: colScope,
      partition: { kind: 'parse', colChunk: [collectionId] },
      limit
    });
    const remaining = limit - parseRows.length;
    if (remaining <= 0) {
      return parseRows;
    }
    const qaRows = await this.fetchPartitionSummarySlice({
      executor,
      scope: colScope,
      partition: { kind: 'qa', colChunk: [collectionId] },
      limit: remaining
    });
    const chunkRows = await this.fetchPartitionSummarySlice({
      executor,
      scope: colScope,
      partition: { kind: 'chunk', colChunk: [collectionId] },
      limit: remaining
    });
    return [...parseRows, ...qaRows, ...chunkRows].sort(compareSummaryItems).slice(0, limit);
  }

  /**
   * 按摘要 ID 回表并在 SQL 中 `LEFT JOIN` 同范围 `dataset_collections` 复核软删与实时暂停状态：
   * - 已软删父行通过 `WHERE dc.delete_time IS NULL` 排除，缺失父行的显式失败历史残留仍保留（暂停分支要求父行存在）；
   * - 已在摘要与回表之间恢复正常的记录会被自然过滤，避免产出无错误无暂停原因或 `mode=unknown` 的幽灵项；
   * - 分块与回退子索引经单条 `LEFT JOIN dataset_data_indexes` 在同一快照读取并按 `seq` 还原。
   */
  private async hydrateSummaryItems({
    executor,
    scope,
    items
  }: {
    executor: QueryExecutor;
    scope: ResolvedScope;
    items: readonly TrainingErrorSummaryItem[];
  }): Promise<Map<string, DatasetTrainingErrorItemDTO>> {
    const parseIds: string[] = [];
    const qaIds: string[] = [];
    const chunkIds: string[] = [];
    for (const item of items) {
      if (item.source === 'parse') parseIds.push(item._id);
      else if (item.source === 'qa') qaIds.push(item._id);
      else chunkIds.push(item._id);
    }

    const rawByKey = new Map<string, Record<string, unknown>>();

    // 1. 解析异常/暂停回表复核。
    for (const idChunk of chunkIdsForBudget({
      ids: parseIds,
      fixedParams: PARSE_FIXED_PARAM_BUFFER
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
        const pausedCollectionStatus = getPausedCollectionStatus(row.training_status);
        const isPaused =
          pausedCollectionStatus !== undefined && row.training_parse_status === 'active';
        if (!isParseError && !isPaused) {
          continue;
        }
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
          lockTime: pausedCollectionStatus !== undefined ? BLOCKED_LOCK_TIME : EPOCH,
          retryCount: 0,
          weight: 0,
          mode: TrainingModeEnum.parse,
          indexes: [],
          ...(isParseError
            ? { errorMsg: extractParseErrorMsg(row.training_json) }
            : { pausedStatus: pausedCollectionStatus })
        });
      }
    }

    // 2. QA 异常/暂停回表复核（联查 dataset_collections 同快照取 delete_time 与实时暂停状态）。
    for (const idChunk of chunkIdsForBudget({
      ids: qaIds,
      fixedParams: HYDRATE_FIXED_PARAM_BUFFER
    })) {
      if (idChunk === undefined || idChunk.length === 0) continue;
      const rows = await executor
        .selectFrom(`${DATASET_QA_TRAININGS_TABLE} as qa`)
        .leftJoin(`${DATASET_COLLECTIONS_TABLE} as dc`, (join) =>
          join
            .onRef('dc._id', '=', 'qa.collection_id')
            .on('dc.team_id', '=', scope.teamId)
            .on('dc.dataset_id', '=', scope.datasetId)
        )
        .select([
          'qa._id',
          'qa.team_id',
          'qa.tmb_id',
          'qa.dataset_id',
          'qa.collection_id',
          'qa.q',
          'qa.chunk_index',
          'qa.data_metadata',
          sql<string | null>`JSON_TYPE(${sql.ref('qa.data_metadata')})`.as(
            'data_metadata_json_type'
          ),
          'qa.status',
          'qa.error_msg',
          'dc.training_status as collection_training_status'
        ])
        .where('qa.team_id', '=', scope.teamId)
        .where('qa.dataset_id', '=', scope.datasetId)
        .where('dc.delete_time', 'is', null)
        .where('qa._id', 'in', idChunk)
        .where((eb) =>
          eb.or([
            sqlIndexedBinaryEq('qa.status', 'error'),
            eb.and([
              sqlIndexedBinaryEq('qa.status', 'active'),
              sqlIndexedBinaryIn('dc.training_status', PAUSED_TRAINING_STATUSES)
            ])
          ])
        )
        .execute();
      for (const row of rows) {
        const isError = row.status === 'error';
        const pausedCollectionStatus = getPausedCollectionStatus(row.collection_training_status);
        const isPausedActive = row.status === 'active' && pausedCollectionStatus !== undefined;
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
          lockTime: pausedCollectionStatus !== undefined ? BLOCKED_LOCK_TIME : EPOCH,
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
            : { pausedStatus: pausedCollectionStatus })
        });
      }
    }

    // 3. 分块回表复核 + 单条 LEFT JOIN 原子读取回退子索引（防止 updateContentAndIndexes 并发提交撕裂正文与索引）。
    for (const idChunk of chunkIdsForBudget({
      ids: chunkIds,
      fixedParams: HYDRATE_FIXED_PARAM_BUFFER
    })) {
      if (idChunk === undefined || idChunk.length === 0) continue;
      const joinedRows = await executor
        .selectFrom(`${DATASET_DATAS_TABLE} as d`)
        .leftJoin(`${DATASET_COLLECTIONS_TABLE} as dc`, (join) =>
          join
            .onRef('dc._id', '=', 'd.collection_id')
            .on('dc.team_id', '=', scope.teamId)
            .on('dc.dataset_id', '=', scope.datasetId)
        )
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
          'dc.training_status as collection_training_status',
          'idx.seq as idx_seq',
          'idx.index_type as idx_type',
          'idx.index_text as idx_text'
        ])
        .where('d.team_id', '=', scope.teamId)
        .where('d.dataset_id', '=', scope.datasetId)
        .where('dc.delete_time', 'is', null)
        .where('d._id', 'in', idChunk)
        .where((eb) =>
          eb.or([
            sqlIndexedBinaryIn('d.index_status', DATA_REBUILD_FAILED_STATUSES),
            eb.and([
              sqlIndexedBinaryIn('d.index_status', DATA_DOCUMENT_WORK_STATUSES),
              eb('d.index_error', '=', 1)
            ]),
            eb.and([
              sqlIndexedBinaryIn('d.index_status', DATA_DOCUMENT_WORK_STATUSES),
              eb.or([eb('d.index_error', 'is', null), eb('d.index_error', '!=', 1)]),
              sqlIndexedBinaryIn('dc.training_status', PAUSED_TRAINING_STATUSES)
            ])
          ])
        )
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
        const pausedCollectionStatus = getPausedCollectionStatus(row.collection_training_status);
        if (mode === null || (!isExplicitError && pausedCollectionStatus === undefined)) {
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
          lockTime: pausedCollectionStatus !== undefined ? BLOCKED_LOCK_TIME : EPOCH,
          retryCount: 0,
          weight: 0,
          mode,
          indexes,
          ...(isExplicitError
            ? { errorMsg: row.index_error_msg ?? '' }
            : { pausedStatus: pausedCollectionStatus })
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

    const { summaries: pageSummaries, total } = await this.fetchRankedPageSummaries({
      executor,
      scope: resolved,
      offset: safeOffset,
      limit: safeLimit
    });
    if (pageSummaries.length === 0) {
      return { items: [], total };
    }

    const hydratedByKey = await this.hydrateSummaryItems({
      executor,
      scope: resolved,
      items: pageSummaries
    });
    const items = pageSummaries.flatMap((summary) => {
      const item = hydratedByKey.get(`${summary.source}:${summary._id}`);
      return item !== undefined ? [item] : [];
    });
    return { items, total };
  }

  /**
   * 按来源单语句 `UNION` + `GROUP BY collection_id` 流式 K 路归并分页选出目标集合，
   * 再仅对页内集合按 rank 0→5 顺序拉取前 `itemLimit` 项预览。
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

    const { parseChunks, qaChunks, chunkChunks } = this.buildScopeChunks(resolved);
    const streams = [
      createChunkedCollectionStream({
        chunks: parseChunks,
        fetchChunkBatch: async ({ colChunk, cursor }) => {
          const res = await sql<{ _id: string }>`
            SELECT \`_id\`
            FROM ${sql.table(DATASET_COLLECTIONS_TABLE)}
            WHERE ${buildParseEligibleWhere({ scope: resolved, colChunk, afterId: cursor })}
            ORDER BY \`_id\` ASC
            LIMIT ${COLLECTION_GROUP_BATCH_SIZE}
          `.execute(executor);
          return res.rows.map((row) => ({ collectionId: row._id, count: 1 }));
        }
      }),
      createChunkedCollectionStream({
        chunks: qaChunks,
        fetchChunkBatch: async ({ colChunk, cursor }) => {
          const unionSubquery = buildQaUnionSubquery({
            scope: resolved,
            colChunk,
            selectColumns: sql`\`qa\`.\`_id\`, \`qa\`.\`collection_id\``,
            afterCollectionId: cursor
          });
          const res = await sql<{ collection_id: string; cnt: unknown }>`
            SELECT \`t\`.\`collection_id\`, COUNT(*) AS \`cnt\`
            FROM ${unionSubquery} AS \`t\`
            GROUP BY \`t\`.\`collection_id\`
            ORDER BY \`t\`.\`collection_id\` ASC
            LIMIT ${COLLECTION_GROUP_BATCH_SIZE}
          `.execute(executor);
          return res.rows.map((row) => ({
            collectionId: row.collection_id,
            count: toSafeCount(row.cnt)
          }));
        }
      }),
      createChunkedCollectionStream({
        chunks: chunkChunks,
        fetchChunkBatch: async ({ colChunk, cursor }) => {
          const unionSubquery = buildChunkUnionSubquery({
            scope: resolved,
            colChunk,
            selectColumns: sql`\`dd\`.\`_id\`, \`dd\`.\`collection_id\``,
            afterCollectionId: cursor
          });
          const res = await sql<{ collection_id: string; cnt: unknown }>`
            SELECT \`t\`.\`collection_id\`, COUNT(*) AS \`cnt\`
            FROM ${unionSubquery} AS \`t\`
            GROUP BY \`t\`.\`collection_id\`
            ORDER BY \`t\`.\`collection_id\` ASC
            LIMIT ${COLLECTION_GROUP_BATCH_SIZE}
          `.execute(executor);
          return res.rows.map((row) => ({
            collectionId: row.collection_id,
            count: toSafeCount(row.cnt)
          }));
        }
      })
    ];

    const selectedCollections: Array<{ collectionId: string; errorCount: number }> = [];
    let total = 0;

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
      const previewSummaries = await this.fetchCollectionPreviewSummaries({
        executor,
        scope: resolved,
        collectionId,
        limit: safeItemLimit
      });
      if (previewSummaries.length === 0) {
        continue;
      }
      const hydratedByKey = await this.hydrateSummaryItems({
        executor,
        scope: resolved,
        items: previewSummaries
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
