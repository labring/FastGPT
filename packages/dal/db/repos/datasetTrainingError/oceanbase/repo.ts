import { sql } from 'kysely';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum,
  trainingModeRankMap
} from '@fastgpt/global/core/dataset/constants';
import { datasetTrainingPausedStatuses } from '@fastgpt/global/core/dataset/type';
import { DatasetDataIndexStatusEnum } from '@fastgpt/global/core/dataset/data/constants';
import {
  datasetDataRebuildFailedStatuses,
  datasetDataRebuildIndexProcessingStatuses,
  datasetDataRebuildSynonymProcessingStatuses,
  datasetDataTrainingStatuses
} from '@fastgpt/global/core/dataset/data/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  chunkOceanBaseByParamBudget,
  compareOceanBaseUtf8,
  decodeOceanBaseThreeStateJson,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  parseOceanBaseTinyIntBoolean,
  sqlBinaryEq,
  sqlBinaryIn,
  sqlBinaryNotEquals
} from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset, resolveEntityIdScope } from '../../../parse';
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
const HAS_ERRORS_SCAN_BATCH_SIZE = 100;

const EPOCH = new Date(0);
const BLOCKED_LOCK_TIME = new Date('2050-01-01');
const PAUSED_TRAINING_STATUSES = [...datasetTrainingPausedStatuses];
const PAUSED_TRAINING_STATUS_SET = new Set<string>(PAUSED_TRAINING_STATUSES);
const DATA_TRAINING_STATUSES = [...datasetDataTrainingStatuses];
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
  indexes_state: number;
  index_error: number | null;
  index_error_msg: string | null;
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

type ResolvedScope = {
  teamId: string;
  datasetId: string;
  collectionIds?: string[];
};

type PausedCollections = {
  deletingIds: string[];
  deletingIdSet: Set<string>;
  pausedIds: string[];
  statusById: Map<string, string>;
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

const chunkIdsForBudget = (
  ids: readonly string[] | undefined,
  fixedParams: number
): Array<string[] | undefined> => {
  if (ids === undefined) {
    return [undefined];
  }
  const available = Math.max(1, 1_500 - fixedParams);
  return chunkOceanBaseByParamBudget({
    items: ids,
    estimateParams: () => 1,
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

/**
 * 跨集合训练异常只读 CQRS 视图的 OceanBase（Kysely + mysql2）仓储实现。
 *
 * - 拆分查询 `dataset_collections`、`dataset_qa_trainings`、`dataset_datas` 并按需批量回查 `dataset_data_indexes`；
 * - 严格按参数预算分片避免 `OR × IN` 爆炸，并在内存完成 `modeRank / chunkIndex / _id` 稳定排序与分页短路。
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
      ...(collectionIds !== undefined ? { collectionIds } : {})
    };
  }

  private async findPausedCollections(
    executor: ReturnType<OceanBaseDatasetTrainingErrorRepository['readDb']>,
    scope: ResolvedScope
  ): Promise<PausedCollections> {
    const deletingIds: string[] = [];
    const deletingIdSet = new Set<string>();
    const statusById = new Map<string, string>();

    const chunks = chunkIdsForBudget(scope.collectionIds, 8);
    for (const colChunk of chunks) {
      const deletingRows = await executor
        .selectFrom(DATASET_COLLECTIONS_TABLE)
        .select(['_id'])
        .where('team_id', '=', scope.teamId)
        .where('dataset_id', '=', scope.datasetId)
        .where('delete_time', 'is not', null)
        .$if(colChunk !== undefined, (qb) => qb.where('_id', 'in', colChunk!))
        .execute();
      for (const row of deletingRows) {
        if (!deletingIdSet.has(row._id)) {
          deletingIdSet.add(row._id);
          deletingIds.push(row._id);
        }
      }

      const pausedRows = await executor
        .selectFrom(DATASET_COLLECTIONS_TABLE)
        .select(['_id', 'training_status'])
        .where('team_id', '=', scope.teamId)
        .where('dataset_id', '=', scope.datasetId)
        .where('delete_time', 'is', null)
        .where('training_status', 'in', PAUSED_TRAINING_STATUSES)
        .where(sqlBinaryIn('training_status', PAUSED_TRAINING_STATUSES))
        .$if(colChunk !== undefined, (qb) => qb.where('_id', 'in', colChunk!))
        .execute();
      for (const row of pausedRows) {
        if (row.training_status !== null && !deletingIdSet.has(row._id)) {
          statusById.set(row._id, row.training_status);
        }
      }
    }

    const pausedIds = Array.from(statusById.keys()).filter((id) => !deletingIdSet.has(id));
    return { deletingIds, deletingIdSet, pausedIds, statusById };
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

    const paused = await this.findPausedCollections(executor, resolved);
    const inlineDeletingIds =
      paused.deletingIds.length > 0 && paused.deletingIds.length <= INLINE_DELETING_ID_THRESHOLD
        ? paused.deletingIds
        : undefined;
    const baseFixedParams = 24 + (inlineDeletingIds?.length ?? 0);
    const scopeChunks = chunkIdsForBudget(resolved.collectionIds, baseFixedParams);

    // 1. 解析错误与暂停阻塞的活跃解析任务。
    for (const colChunk of scopeChunks) {
      const parseErr = await executor
        .selectFrom(DATASET_COLLECTIONS_TABLE)
        .select(['_id'])
        .where('team_id', '=', resolved.teamId)
        .where('dataset_id', '=', resolved.datasetId)
        .where('delete_time', 'is', null)
        .where('training_parse_status', '=', 'error')
        .where(sqlBinaryEq('training_parse_status', 'error'))
        .$if(colChunk !== undefined, (qb) => qb.where('_id', 'in', colChunk!))
        .limit(1)
        .executeTakeFirst();
      if (parseErr !== undefined) {
        return true;
      }

      if (paused.pausedIds.length > 0) {
        const parsePaused = await executor
          .selectFrom(DATASET_COLLECTIONS_TABLE)
          .select(['_id'])
          .where('team_id', '=', resolved.teamId)
          .where('dataset_id', '=', resolved.datasetId)
          .where('delete_time', 'is', null)
          .where('training_status', 'in', PAUSED_TRAINING_STATUSES)
          .where(sqlBinaryIn('training_status', PAUSED_TRAINING_STATUSES))
          .where('training_parse_status', '=', 'active')
          .where(sqlBinaryEq('training_parse_status', 'active'))
          .$if(colChunk !== undefined, (qb) => qb.where('_id', 'in', colChunk!))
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
          return executor
            .selectFrom(DATASET_QA_TRAININGS_TABLE)
            .select(['collection_id'])
            .$if(needsScan, (qb) => qb.distinct())
            .where('team_id', '=', resolved.teamId)
            .where('dataset_id', '=', resolved.datasetId)
            .where('status', '=', 'error')
            .where(sqlBinaryEq('status', 'error'))
            .$if(colChunk !== undefined, (qb) => qb.where('collection_id', 'in', colChunk!))
            .$if(inlineDeletingIds !== undefined, (qb) =>
              qb.where('collection_id', 'not in', inlineDeletingIds!)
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

    const pausedChunks = chunkIdsForBudget(paused.pausedIds, 16);
    for (const pausedChunk of pausedChunks) {
      if (pausedChunk === undefined || pausedChunk.length === 0) continue;
      const qaPaused = await executor
        .selectFrom(DATASET_QA_TRAININGS_TABLE)
        .select(['_id'])
        .where('team_id', '=', resolved.teamId)
        .where('dataset_id', '=', resolved.datasetId)
        .where('collection_id', 'in', pausedChunk)
        .where('status', '=', 'active')
        .where(sqlBinaryEq('status', 'active'))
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
          return executor
            .selectFrom(DATASET_DATAS_TABLE)
            .select(['collection_id'])
            .$if(needsScan, (qb) => qb.distinct())
            .where('team_id', '=', resolved.teamId)
            .where('dataset_id', '=', resolved.datasetId)
            .where('index_status', 'in', DATA_TRAINING_STATUSES)
            .where(sqlBinaryIn('index_status', DATA_TRAINING_STATUSES))
            .where('index_error', '=', 1)
            .$if(colChunk !== undefined, (qb) => qb.where('collection_id', 'in', colChunk!))
            .$if(inlineDeletingIds !== undefined, (qb) =>
              qb.where('collection_id', 'not in', inlineDeletingIds!)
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
          return executor
            .selectFrom(DATASET_DATAS_TABLE)
            .select(['collection_id'])
            .$if(needsScan, (qb) => qb.distinct())
            .where('team_id', '=', resolved.teamId)
            .where('dataset_id', '=', resolved.datasetId)
            .where('index_status', 'in', DATA_REBUILD_FAILED_STATUSES)
            .where(sqlBinaryIn('index_status', DATA_REBUILD_FAILED_STATUSES))
            .$if(colChunk !== undefined, (qb) => qb.where('collection_id', 'in', colChunk!))
            .$if(inlineDeletingIds !== undefined, (qb) =>
              qb.where('collection_id', 'not in', inlineDeletingIds!)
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
      const chunkPaused = await executor
        .selectFrom(DATASET_DATAS_TABLE)
        .select(['_id'])
        .where('team_id', '=', resolved.teamId)
        .where('dataset_id', '=', resolved.datasetId)
        .where('collection_id', 'in', pausedChunk)
        .where('index_status', 'in', DATA_TRAINING_STATUSES)
        .where(sqlBinaryIn('index_status', DATA_TRAINING_STATUSES))
        .limit(1)
        .executeTakeFirst();
      if (chunkPaused !== undefined) {
        return true;
      }
    }

    return false;
  }

  private async fetchSummaryItems(
    executor: ReturnType<OceanBaseDatasetTrainingErrorRepository['readDb']>,
    scope: ResolvedScope,
    paused: PausedCollections
  ): Promise<TrainingErrorSummaryItem[]> {
    const byKey = new Map<string, TrainingErrorSummaryItem>();
    const addSummary = (item: TrainingErrorSummaryItem): void => {
      const key = `${item.source}:${item._id}`;
      if (!byKey.has(key)) {
        byKey.set(key, item);
      }
    };

    const inlineDeletingIds =
      paused.deletingIds.length > 0 && paused.deletingIds.length <= INLINE_DELETING_ID_THRESHOLD
        ? paused.deletingIds
        : undefined;
    const scopeChunks = chunkIdsForBudget(
      scope.collectionIds,
      24 + (inlineDeletingIds?.length ?? 0)
    );
    const pausedChunks = chunkIdsForBudget(paused.pausedIds, 24);

    for (const colChunk of scopeChunks) {
      const parseErrorRows = await executor
        .selectFrom(DATASET_COLLECTIONS_TABLE)
        .select(['_id'])
        .where('team_id', '=', scope.teamId)
        .where('dataset_id', '=', scope.datasetId)
        .where('delete_time', 'is', null)
        .where('training_parse_status', '=', 'error')
        .where(sqlBinaryEq('training_parse_status', 'error'))
        .$if(colChunk !== undefined, (qb) => qb.where('_id', 'in', colChunk!))
        .execute();
      for (const row of parseErrorRows) {
        addSummary({
          source: 'parse',
          _id: row._id,
          collectionId: row._id,
          mode: TrainingModeEnum.parse,
          modeRank: trainingModeRankMap[TrainingModeEnum.parse],
          chunkIndex: 0
        });
      }

      if (paused.pausedIds.length > 0) {
        const parsePausedRows = await executor
          .selectFrom(DATASET_COLLECTIONS_TABLE)
          .select(['_id'])
          .where('team_id', '=', scope.teamId)
          .where('dataset_id', '=', scope.datasetId)
          .where('delete_time', 'is', null)
          .where('training_status', 'in', PAUSED_TRAINING_STATUSES)
          .where(sqlBinaryIn('training_status', PAUSED_TRAINING_STATUSES))
          .where('training_parse_status', '=', 'active')
          .where(sqlBinaryEq('training_parse_status', 'active'))
          .$if(colChunk !== undefined, (qb) => qb.where('_id', 'in', colChunk!))
          .execute();
        for (const row of parsePausedRows) {
          addSummary({
            source: 'parse',
            _id: row._id,
            collectionId: row._id,
            mode: TrainingModeEnum.parse,
            modeRank: trainingModeRankMap[TrainingModeEnum.parse],
            chunkIndex: 0
          });
        }
      }

      const qaErrorRows = await executor
        .selectFrom(DATASET_QA_TRAININGS_TABLE)
        .select(['_id', 'collection_id', 'chunk_index'])
        .where('team_id', '=', scope.teamId)
        .where('dataset_id', '=', scope.datasetId)
        .where('status', '=', 'error')
        .where(sqlBinaryEq('status', 'error'))
        .$if(colChunk !== undefined, (qb) => qb.where('collection_id', 'in', colChunk!))
        .$if(inlineDeletingIds !== undefined, (qb) =>
          qb.where('collection_id', 'not in', inlineDeletingIds!)
        )
        .execute();
      for (const row of qaErrorRows) {
        if (paused.deletingIdSet.has(row.collection_id)) continue;
        addSummary({
          source: 'qa',
          _id: row._id,
          collectionId: row.collection_id,
          mode: TrainingModeEnum.qa,
          modeRank: trainingModeRankMap[TrainingModeEnum.qa],
          chunkIndex: row.chunk_index ?? 0
        });
      }

      const chunkErrorRows = await executor
        .selectFrom(DATASET_DATAS_TABLE)
        .select(['_id', 'collection_id', 'index_status', 'chunk_index'])
        .where('team_id', '=', scope.teamId)
        .where('dataset_id', '=', scope.datasetId)
        .where('index_status', 'in', DATA_TRAINING_STATUSES)
        .where(sqlBinaryIn('index_status', DATA_TRAINING_STATUSES))
        .where('index_error', '=', 1)
        .$if(colChunk !== undefined, (qb) => qb.where('collection_id', 'in', colChunk!))
        .$if(inlineDeletingIds !== undefined, (qb) =>
          qb.where('collection_id', 'not in', inlineDeletingIds!)
        )
        .execute();
      for (const row of chunkErrorRows) {
        if (paused.deletingIdSet.has(row.collection_id)) continue;
        const mode = resolveDataMode(row.index_status);
        addSummary({
          source: 'chunk',
          _id: row._id,
          collectionId: row.collection_id,
          mode,
          modeRank: getTrainingModeRank(mode),
          chunkIndex: row.chunk_index ?? 0
        });
      }

      const chunkRebuildFailedRows = await executor
        .selectFrom(DATASET_DATAS_TABLE)
        .select(['_id', 'collection_id', 'index_status', 'chunk_index'])
        .where('team_id', '=', scope.teamId)
        .where('dataset_id', '=', scope.datasetId)
        .where('index_status', 'in', DATA_REBUILD_FAILED_STATUSES)
        .where(sqlBinaryIn('index_status', DATA_REBUILD_FAILED_STATUSES))
        .$if(colChunk !== undefined, (qb) => qb.where('collection_id', 'in', colChunk!))
        .$if(inlineDeletingIds !== undefined, (qb) =>
          qb.where('collection_id', 'not in', inlineDeletingIds!)
        )
        .execute();
      for (const row of chunkRebuildFailedRows) {
        if (paused.deletingIdSet.has(row.collection_id)) continue;
        const mode = resolveDataMode(row.index_status);
        addSummary({
          source: 'chunk',
          _id: row._id,
          collectionId: row.collection_id,
          mode,
          modeRank: getTrainingModeRank(mode),
          chunkIndex: row.chunk_index ?? 0
        });
      }
    }

    for (const pausedChunk of pausedChunks) {
      if (pausedChunk === undefined || pausedChunk.length === 0) continue;

      const qaPausedRows = await executor
        .selectFrom(DATASET_QA_TRAININGS_TABLE)
        .select(['_id', 'collection_id', 'chunk_index'])
        .where('team_id', '=', scope.teamId)
        .where('dataset_id', '=', scope.datasetId)
        .where('collection_id', 'in', pausedChunk)
        .where('status', '=', 'active')
        .where(sqlBinaryEq('status', 'active'))
        .execute();
      for (const row of qaPausedRows) {
        addSummary({
          source: 'qa',
          _id: row._id,
          collectionId: row.collection_id,
          mode: TrainingModeEnum.qa,
          modeRank: trainingModeRankMap[TrainingModeEnum.qa],
          chunkIndex: row.chunk_index ?? 0
        });
      }

      const chunkPausedRows = await executor
        .selectFrom(DATASET_DATAS_TABLE)
        .select(['_id', 'collection_id', 'index_status', 'chunk_index'])
        .where('team_id', '=', scope.teamId)
        .where('dataset_id', '=', scope.datasetId)
        .where('collection_id', 'in', pausedChunk)
        .where('index_status', 'in', DATA_TRAINING_STATUSES)
        .where(sqlBinaryIn('index_status', DATA_TRAINING_STATUSES))
        .execute();
      for (const row of chunkPausedRows) {
        const mode = resolveDataMode(row.index_status);
        addSummary({
          source: 'chunk',
          _id: row._id,
          collectionId: row.collection_id,
          mode,
          modeRank: getTrainingModeRank(mode),
          chunkIndex: row.chunk_index ?? 0
        });
      }
    }

    return Array.from(byKey.values());
  }

  private async hydrateSummaryItems(
    executor: ReturnType<OceanBaseDatasetTrainingErrorRepository['readDb']>,
    items: readonly TrainingErrorSummaryItem[],
    paused: PausedCollections
  ): Promise<Map<string, DatasetTrainingErrorItemDTO>> {
    const parseIds: string[] = [];
    const qaIds: string[] = [];
    const chunkIds: string[] = [];
    for (const item of items) {
      if (item.source === 'parse') parseIds.push(item._id);
      else if (item.source === 'qa') qaIds.push(item._id);
      else chunkIds.push(item._id);
    }

    const rawByKey = new Map<string, Record<string, unknown>>();

    for (const idChunk of chunkIdsForBudget(parseIds, 4)) {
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
        .where('_id', 'in', idChunk)
        .where('delete_time', 'is', null)
        .execute();
      for (const row of rows) {
        const isParseError = row.training_parse_status === 'error';
        const isPaused =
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
          lockTime: isPaused ? BLOCKED_LOCK_TIME : EPOCH,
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

    for (const idChunk of chunkIdsForBudget(qaIds, 4)) {
      if (idChunk === undefined || idChunk.length === 0) continue;
      const rows = await executor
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
          sql<string | null>`JSON_TYPE(${sql.ref('data_metadata')})`.as('data_metadata_json_type'),
          'status',
          'error_msg'
        ])
        .where('_id', 'in', idChunk)
        .execute();
      for (const row of rows) {
        const isError = row.status === 'error';
        const collectionPausedStatus = paused.statusById.get(row.collection_id);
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

    const chunkRows: Array<{
      _id: string;
      team_id: string;
      tmb_id: string;
      dataset_id: string;
      collection_id: string;
      q: string | null;
      a: string | null;
      image_id: string | null;
      image_desc_map: unknown;
      image_desc_map_json_type: string | null;
      metadata: unknown;
      metadata_json_type: string | null;
      draft_indexes: unknown;
      draft_indexes_json_type: string | null;
      indexes_state: number;
      chunk_index: number | null;
      index_status: string | null;
      index_error: number | null;
      index_error_msg: string | null;
      training_index_size: number | null;
    }> = [];
    for (const idChunk of chunkIdsForBudget(chunkIds, 4)) {
      if (idChunk === undefined || idChunk.length === 0) continue;
      const rows = await executor
        .selectFrom(DATASET_DATAS_TABLE)
        .select([
          '_id',
          'team_id',
          'tmb_id',
          'dataset_id',
          'collection_id',
          'q',
          'a',
          'image_id',
          'image_desc_map',
          sql<string | null>`JSON_TYPE(${sql.ref('image_desc_map')})`.as(
            'image_desc_map_json_type'
          ),
          'metadata',
          sql<string | null>`JSON_TYPE(${sql.ref('metadata')})`.as('metadata_json_type'),
          'draft_indexes',
          sql<string | null>`JSON_TYPE(${sql.ref('draft_indexes')})`.as('draft_indexes_json_type'),
          'indexes_state',
          'chunk_index',
          'index_status',
          'index_error',
          'index_error_msg',
          'training_index_size'
        ])
        .where('_id', 'in', idChunk)
        .execute();
      chunkRows.push(...rows);
    }

    // 仅当 draft_indexes 为 NULL / JSON null（等价 Mongo $ifNull）且主表标记持有数组时，回查 ER 子表。
    const needsFallbackIndexIds: string[] = [];
    const draftByDataId = new Map<string, unknown>();
    for (const row of chunkRows) {
      const draftIndexes = decodeOceanBaseThreeStateJson(
        row.draft_indexes,
        row.draft_indexes_json_type
      );
      draftByDataId.set(row._id, draftIndexes);
      if (
        (draftIndexes === undefined || draftIndexes === null) &&
        row.indexes_state === DATASET_DATA_INDEXES_STATE_ARRAY
      ) {
        needsFallbackIndexIds.push(row._id);
      }
    }

    const childIndexesById = new Map<string, Array<{ type: string; text: string }>>();
    for (const idChunk of chunkIdsForBudget(needsFallbackIndexIds, 4)) {
      if (idChunk === undefined || idChunk.length === 0) continue;
      const indexRows = await executor
        .selectFrom(DATASET_DATA_INDEXES_TABLE)
        .select(['dataset_data_id', 'seq', 'index_type', 'index_text'])
        .where('dataset_data_id', 'in', idChunk)
        .orderBy('dataset_data_id', 'asc')
        .orderBy('seq', 'asc')
        .execute();
      for (const idxRow of indexRows) {
        const list = childIndexesById.get(idxRow.dataset_data_id) ?? [];
        list.push({ type: idxRow.index_type, text: idxRow.index_text });
        childIndexesById.set(idxRow.dataset_data_id, list);
      }
    }

    for (const row of chunkRows) {
      const draftIndexes = draftByDataId.get(row._id);
      const indexes =
        draftIndexes !== undefined && draftIndexes !== null
          ? draftIndexes
          : (childIndexesById.get(row._id) ?? []);
      const isExplicitError =
        parseOceanBaseTinyIntBoolean(row.index_error) === true ||
        (row.index_status !== null && DATA_REBUILD_FAILED_STATUS_SET.has(row.index_status));
      const collectionPausedStatus = paused.statusById.get(row.collection_id);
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
        mode: resolveDataMode(row.index_status),
        indexes,
        ...(isExplicitError
          ? { errorMsg: row.index_error_msg ?? '' }
          : { pausedStatus: collectionPausedStatus })
      });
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

    const paused = await this.findPausedCollections(executor, resolved);
    const summaries = await this.fetchSummaryItems(executor, resolved, paused);
    const total = summaries.length;
    if (total === 0 || safeOffset >= total) {
      return { items: [], total };
    }

    summaries.sort(compareSummaryItems);
    const pageSummaries = summaries.slice(safeOffset, safeOffset + safeLimit);
    const hydratedByKey = await this.hydrateSummaryItems(executor, pageSummaries, paused);
    const items = pageSummaries.flatMap((summary) => {
      const item = hydratedByKey.get(`${summary.source}:${summary._id}`);
      return item !== undefined ? [item] : [];
    });
    return { items, total };
  }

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

    const paused = await this.findPausedCollections(executor, resolved);
    const summaries = await this.fetchSummaryItems(executor, resolved, paused);
    const byCollectionId = new Map<string, TrainingErrorSummaryItem[]>();
    for (const summary of summaries) {
      const group = byCollectionId.get(summary.collectionId);
      if (group !== undefined) {
        group.push(summary);
      } else {
        byCollectionId.set(summary.collectionId, [summary]);
      }
    }

    const sortedCollectionIds = Array.from(byCollectionId.keys()).sort(compareOceanBaseUtf8);
    const total = sortedCollectionIds.length;
    if (total === 0 || safeItemLimit === 0 || safeOffset >= total) {
      return { list: [], total };
    }

    const pageCollectionIds = sortedCollectionIds.slice(safeOffset, safeOffset + safeLimit);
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
    for (const idChunk of chunkIdsForBudget(pageCollectionIds, 8)) {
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

    const previewSummariesByCollection = new Map<string, TrainingErrorSummaryItem[]>();
    const allPreviewSummaries: TrainingErrorSummaryItem[] = [];
    for (const colId of pageCollectionIds) {
      if (!collectionMap.has(colId)) {
        continue;
      }
      const group = byCollectionId.get(colId) ?? [];
      group.sort(compareSummaryItems);
      const previews = group.slice(0, safeItemLimit);
      previewSummariesByCollection.set(colId, previews);
      allPreviewSummaries.push(...previews);
    }

    const hydratedByKey =
      allPreviewSummaries.length > 0
        ? await this.hydrateSummaryItems(executor, allPreviewSummaries, paused)
        : new Map<string, DatasetTrainingErrorItemDTO>();

    const list = pageCollectionIds.flatMap((colId) => {
      const collection = collectionMap.get(colId);
      const errorCount = byCollectionId.get(colId)?.length ?? 0;
      const previews = previewSummariesByCollection.get(colId) ?? [];
      const items = previews.flatMap((summary) => {
        const item = hydratedByKey.get(`${summary.source}:${summary._id}`);
        return item !== undefined ? [item] : [];
      });
      if (collection === undefined || items.length === 0) {
        return [];
      }
      return [{ collection, items, errorCount }];
    });
    return { list, total };
  }
}
